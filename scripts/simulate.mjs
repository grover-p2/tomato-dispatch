import {api,metrics,request,ping,event,sign,claim,inbox,status,sleep} from './client.mjs'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'

const count=Number(process.env.ORDERS||process.argv[2]||200)
assert.ok(Number.isInteger(count)&&count>0&&count<=1000)
const fleet=Number(process.env.RIDERS||100)
assert.ok(Number.isInteger(fleet)&&fleet>=1&&fleet<=1000)
const near={lat:count===1000?(fleet===500?22:23):count===200?25:26,lng:77}
const clock=()=>performance.now()
const round=x=>Math.round(x*100)/100
function distribution(values){
  assert.ok(values.length&&values.every(x=>Number.isFinite(x)&&x>=0))
  const sorted=[...values].sort((a,b)=>a-b)
  const p=q=>round(sorted[Math.ceil(q*sorted.length)-1])
  return {n:sorted.length,p50:p(.5),p95:p(.95),p99:p(.99),max:p(1)}
}
async function pool(items,fn){
  let cursor=0
  await Promise.all(Array.from({length:16},async()=>{
    while(cursor<items.length){
      const i=cursor++
      await fn(items[i],i)
    }
  }))
}
function database(ids){
  const list=[...ids].map(id=>{assert.match(id,/^[a-f0-9-]{36}$/);return "'"+id+"'"}).join(',')
  const sql=`WITH observations AS (
    SELECT *,min(recorded_at) OVER (PARTITION BY offer_id) AS issued
    FROM qa_load WHERE order_id IN (${list})), attempts AS (
    SELECT order_id,min(recorded_at) AS offered,
      min(recorded_at) FILTER (WHERE state='ACCEPTED') AS assigned,
      min(recorded_at-issued) FILTER (WHERE state='ACCEPTED') AS response,
      count(*) FILTER (WHERE state='ACCEPTED') AS winners,
      count(*) FILTER (WHERE state='EXPIRED') AS expired,
      count(*) FILTER (WHERE state='CANCELLED') AS rejected,
      max(load) AS peak,count(*) FILTER(WHERE load>capacity OR load<0 OR slot_load>1) AS violations
    FROM observations GROUP BY order_id)
    SELECT json_agg(json_build_object(
      'dispatch',extract(epoch FROM offered-h.occurred_at)*1000,
      'response',extract(epoch FROM response)*1000,
      'assignment',extract(epoch FROM assigned-h.occurred_at)*1000,
      'status',o.status,'wins',winners,'violations',violations,'peak',peak,
      'expired',expired,'rejected',rejected))
    FROM attempts a JOIN orders o ON a.order_id=o.id
    JOIN order_history h ON h.order_id=o.id AND h.event='READY'`
  const rows=JSON.parse(execFileSync('docker',['compose','exec','-T','postgres','psql','-U','tomato',
    '-d','tomato','-qAt','-v','ON_ERROR_STOP=1'],{input:sql+';',encoding:'utf8'}))
  assert.equal(rows.length,count)
  assert.ok(rows.every(r=>r.status==='DELIVERED'&&r.wins===1))
  const sum=k=>rows.reduce((n,r)=>n+r[k],0)
  return {dispatchMs:distribution(rows.map(r=>r.dispatch)),assignmentMs:distribution(rows.map(r=>r.assignment)),
    winningOfferToAcceptMs:distribution(rows.map(r=>r.response)),
    firstOfferOver5s:rows.filter(r=>r.dispatch>5000).length,
    firstOfferOver30s:rows.filter(r=>r.dispatch>30000).length,
    dbDoubleAssignments:rows.filter(x=>x.wins>1).length,dbCapacityViolations:sum('violations'),
    peakReservedAndAssigned:Math.max(...rows.map(x=>x.peak)),expired:sum('expired'),cancelledOffers:sum('rejected')}
}

const sse=[],gps=[],moves=new Map(),orders=new Map(),assigned=new Set(),delivered=new Set(),loads=new Map()
let doubles=0,violations=0,peak=0,waves=0,rejected=0,withdrawals=0,ignored,streams=0
async function subscribe([o,r]){
  const res=await request('/orders/'+o.id+'/track',orders.get(o.id).customer,undefined,{},true)
  assert.equal(res.status,200)
  const reader=res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer=''
  async function next(){
    for(;;){
      while(!buffer.includes('\n\n')){
        const chunk=await reader.read()
        assert.ok(!chunk.done,'Stream ended before GPS update')
        buffer+=chunk.value
      }
      const i=buffer.indexOf('\n\n'),line=buffer.slice(0,i)
      buffer=buffer.slice(i+2)
      if(!line.startsWith('data: '))continue
      const frame=JSON.parse(line.slice(6))
      assert.equal(frame.id,o.id)
      assert.equal(frame.rider_id,r.id)
      return frame
    }
  }
  const first=await next()
  assert.equal(first.status,'PICKED_UP')
  return async()=>{
    try{
      for(;;){
        const update=await next()
        if(update.location?.at===first.location?.at)continue
        const start=moves.get(r.id+':'+update.location?.lat.toFixed(6))
        assert.ok(start!==undefined,'Unmatched GPS observation')
        sse.push(clock()-start)
        return
      }
    }finally{await reader.cancel()}
  }
}
async function simulate(){
  const {riders,customers,restaurants}=await api('/eval/actors',null,{
    riders:fleet,restaurants:10,customers:100,near,rider_capacity:2})
  assert.equal(riders.length,fleet)
  const start=clock()
  async function move(){
    const wave=++waves
    await pool(riders,async(r,i)=>{
      const lat=near.lat+.01*Math.sin(i+wave/5)
      const sent=clock()
      moves.set(r.id+':'+lat.toFixed(6),sent)
      const answer=await ping(r,{lat,lng:near.lng+.01*Math.cos(3*i+wave/5)})
      assert.equal(answer.applied,true)
      gps.push(clock()-sent)
    })
  }
  const pending=[]
  const timer=setInterval(()=>pending.push(move().catch(e=>e)),5000)
  const ignoreCount=Number(process.env.TIMEOUT_OFFERS??1)
  assert.ok([0,1].includes(ignoreCount))
  const rejectCount=Number(process.env.REJECT_OFFERS??Math.min(4,count-ignoreCount))
  assert.ok(Number.isInteger(rejectCount)&&rejectCount>=0&&rejectCount<=count-ignoreCount)
  try{
    await move()
    // Allow inbox polls as soon as preparation starts. Register the order
    // before READY so a fast worker can never beat the in-memory lookup.
    let failure,readyCount=0,earlyAccepts=0,openStreams=0
    const work=[]
    const run=task=>work.push(task.catch(e=>{failure??=e}))
    run(pool(Array.from({length:count}),async(_,i)=>{
      const customer=customers[i%100],shop=restaurants[i%10]
      const o=await api('/orders',customer,{restaurant_id:shop.id,total:100+i,
        delivery_location:{lat:near.lat+.015,lng:near.lng+.01}},{'Idempotency-Key':crypto.randomUUID()})
      const raw=event(o)
      await api('/payments/webhook',null,raw,sign(raw))
      await status(o,shop,'ACCEPTED')
      await sleep(50+i%100)
      const sent=clock()
      orders.set(o.id,{customer,sent})
      await status(o,shop,'READY')
      readyCount++
    }))
    async function finish(batch){
      await pool(batch,([o,r])=>status(o,r,'PICKED_UP'))
      const sample=batch.slice(0,24-openStreams)
      openStreams+=sample.length
      streams=Math.max(streams,openStreams)
      try{
        await Promise.all([sleep(5100),...sample.map(async pair=>(await subscribe(pair))())])
      }finally{openStreams-=sample.length}
      await pool(batch,async([o,r])=>{
        const done=await status(o,r,'DELIVERED')
        assert.equal(done.status,'DELIVERED')
        loads.set(r.id,loads.get(r.id)-1)
        delivered.add(o.id)
      })
    }
    while(delivered.size<count){
      if(failure)throw failure
      assert.ok(clock()-start<120000,'Simulation exceeded two minutes')
      if(!orders.size||assigned.size===count){await sleep(50);continue}
      const batch=[]
      await pool(riders.filter(r=>(loads.get(r.id)||0)<r.capacity),async r=>{
        for(const f of await inbox(r)){
          const item=orders.get(f.order_id)
          if(!item)continue
          item.firstSeen??=clock()-item.sent
          if(ignoreCount&&!ignored)ignored=f
          if(ignored?.offer_id===f.offer_id)continue
          if(rejected<rejectCount&&!item.declined&&f.order_id!==ignored?.order_id){
            item.declined=r.id
            rejected++
            const result=await api(claim(r,f).replace('/accept','/reject'),r,{})
            assert.equal(result.rejected,true)
            continue
          }
          const accepted=await request(claim(r,f),r,{})
          // A different pickup can invalidate the original detour. Keep polling
          // the unassigned order and verify the cancelled reservation in SQL.
          if(accepted.code===409&&accepted.data.error?.message==='Route changed, offer withdrawn'){
            withdrawals++
            continue
          }
          assert.equal(accepted.code,200,JSON.stringify(accepted.data.error))
          const o=accepted.data
          assert.equal(o.rider_id,r.id)
          assert.equal(o.id,f.order_id)
          if(assigned.has(o.id))doubles++
          if(readyCount<count)earlyAccepts++
          assigned.add(o.id)
          const load=(loads.get(r.id)||0)+1
          loads.set(r.id,load)
          peak=Math.max(peak,load)
          if(load>r.capacity)violations++
          batch.push([o,r])
        }
      })
      if(batch.length)run(finish(batch))
      await sleep(batch.length?150:500)
    }
    await Promise.all(work)
    if(failure)throw failure
    assert.equal(readyCount,count)
    console.log('Accepted before all READY responses',earlyAccepts)
  }finally{clearInterval(timer)}
  for(const result of await Promise.all(pending))if(result instanceof Error)throw result
  const elapsed=clock()-start
  const db=process.env.QA_DB==='1'?database(orders.keys()):{}
  const report={orders:count,riders:riders.length,elapsedMs:round(elapsed),uniqueAssignments:assigned.size,
    assignmentSuccessPct:round(100*assigned.size/count),delivered:delivered.size,doubleAssignments:doubles,
    capacityViolations:violations,peakAssigned:peak,rejections:rejected,ignoredOffers:ignored?1:0,
    routeWithdrawals:withdrawals,unexpectedErrors:metrics.errors-withdrawals,
    apiRequests:metrics.requests,apiErrors:metrics.errors,apiErrorPct:round(100*metrics.errors/metrics.requests),
    waves,gpsPerSecond:round(gps.length*1000/elapsed),gpsMs:distribution(gps),
    simultaneousStreams:streams,sseGpsMs:distribution(sse),
    firstObservedMs:distribution([...orders.values()].map(x=>x.firstSeen)),...db}
  console.log('SIMULATION '+JSON.stringify(report))
  assert.equal(rejected,rejectCount)
  if(process.env.QA_DB==='1'){
    assert.equal(db.expired,ignoreCount)
    assert.equal(db.cancelledOffers,rejectCount+withdrawals)
    assert.equal(db.dbCapacityViolations+db.dbDoubleAssignments,0)
  }
  assert.equal(doubles+violations,0)
  assert.equal(metrics.errors,withdrawals)
  assert.ok(elapsed<120000&&assigned.size===count&&delivered.size===count)
}
try{await simulate()}catch(e){console.error('Aborted run',metrics);throw e}


