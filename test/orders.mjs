import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {api,request,event,sign,place,ping,inbox,claim,sleep} from '../scripts/client.mjs'

const near={lat:20,lng:77}
const {customers:[customer,other],restaurants:[shop,foreign],riders:[rider,stranger]}=
  await api('/eval/actors',null,{near,riders:2,restaurants:2,customers:2,rider_capacity:1})
const admin=process.env.ADMIN_TOKEN?{token:process.env.ADMIN_TOKEN}:null
const path=o=>'/orders/'+o.id
const read=o=>api(path(o),customer)
const move=(o,user,status)=>request(path(o)+'/status',user,{status})
const post=(key,body,user=customer)=>request('/orders',user,body,{'Idempotency-Key':key})
const hook=(raw,headers=sign(raw))=>request('/payments/webhook',null,raw,headers)
function checkOrder(data,o,status){
  assert.equal(data.id,o.id)
  assert.equal(data.total,o.total)
  assert.equal(data.status,status)
}
async function advance(o,user,status){
  const res=await move(o,user,status)
  assert.equal(res.code,200)
  checkOrder(res.data,o,status)
  return res.data
}
async function paid(){
  const o=await place(customer,shop)
  const res=await hook(event(o))
  assert.equal(res.code,200)
  checkOrder(res.data,o,'PLACED')
  assert.equal(res.data.paid,true)
  return res.data
}
async function offer(o){
  for(let i=0;i<100;i++){
    const found=(await inbox(rider)).find(x=>x.order_id===o.id)
    if(found)return found
    await sleep(75)
  }
  assert.fail('Timed out waiting for ready event')
}

test('customer-scoped unique key, JSON equality and simultaneous body conflicts',async()=>{
  const key=randomUUID()
  const body={restaurant_id:shop.id,total:500}
  assert.equal((await request('/orders',customer,body)).code,400)
  assert.equal((await post(key,body,shop)).code,403)
  assert.equal((await post(key,body,rider)).code,403)
  const group=await Promise.all(Array.from({length:50},(_,i)=>
    post(key,i%2?body:{total:500,restaurant_id:shop.id})))
  assert.equal(group.filter(r=>r.code===201).length,1)
  assert.equal(group.filter(r=>r.code===200).length,49)
  assert.equal(new Set(group.map(r=>r.data.id)).size,1)
  const o=group[0].data
  for(const x of group)checkOrder(x.data,o,'PLACED')
  for(const diff of [{total:501},{restaurant_id:foreign.id},{delivery_location:near}]){
    assert.equal((await post(key,{...body,...diff})).code,409)
  }
  const separate=await post(key,body,other)
  assert.equal(separate.code,201)
  assert.notEqual(separate.data.id,o.id)
  await advance(o,customer,'CANCELLED')
  checkOrder((await post(key,body)).data,o,'CANCELLED')
  const key2=randomUUID()
  const attempts=await Promise.all(Array.from({length:32},(_,i)=>post(key2,{...body,total:500+i%2})))
  const winners=attempts.filter(x=>x.code===201)
  assert.equal(winners.length,1)
  assert.equal(attempts.filter(x=>x.code===200).length,15)
  assert.equal(attempts.filter(x=>x.code===409).length,16)
  for(const x of attempts.filter(x=>x.code!==409))checkOrder(x.data,winners[0].data,'PLACED')
})

test('webhook checks exact bytes, timestamp, signature and event shape before mutation',async()=>{
  const o=await place(customer,shop)
  const raw=event(o),time=Math.floor(Date.now()/1000)
  const pretty=JSON.stringify(JSON.parse(raw),null,2)+'\n'
  for(const [body,headers] of [
    [raw,{}],[pretty,sign(raw)],[raw+' ',sign(raw)],[raw,sign(raw,time-301)],
    [raw,sign(raw,time+600)],[raw,{'X-Signature':'t='+time+',v1=bad'}],
    [raw,{'X-Signature':'t='+time+',v1='+'0'.repeat(64)}]
  ])assert.equal((await hook(body,headers)).code,401)
  assert.equal((await hook(raw.replace('payment.succeeded','payment.failed'))).code,400)
  assert.equal((await hook(event({...o,total:o.total+1}))).code,422)
  assert.equal((await read(o)).paid,false)
  const ok=await hook(pretty)
  assert.equal(ok.code,200)
  assert.equal(ok.data.duplicate,false)
  assert.equal((await hook(raw)).data.duplicate,true)
  assert.equal((await hook(event(o))).code,409)
})
test('payment replay is a no-op even after acceptance and competing orders cannot share an event',async()=>{
  const o=await place(customer,shop)
  const raw=event(o)
  const responses=await Promise.all(Array.from({length:24},()=>hook(raw)))
  assert.ok(responses.every(x=>x.code===200))
  assert.equal(responses.filter(x=>x.data.duplicate===false).length,1)
  assert.equal(responses.filter(x=>x.data.duplicate===true).length,23)
  const accepted=await advance(o,shop,'ACCEPTED')
  const repeated=await hook(raw)
  assert.equal(repeated.data.duplicate,true)
  checkOrder(repeated.data,o,'ACCEPTED')
  assert.equal(repeated.data.updated_at,accepted.updated_at)
  const pair=await Promise.all([place(customer,shop),place(customer,shop)])
  const id=randomUUID()
  const dual=await Promise.all(pair.map(x=>hook(JSON.stringify({...JSON.parse(event(x)),id}))))
  assert.deepEqual(dual.map(x=>x.code).sort(),[200,409])
  assert.equal((await Promise.all(pair.map(read))).filter(x=>x.paid).length,1)
})

test('complete 6 by 6 transition matrix, payment gate and resource ownership',async()=>{
  const o=await place(customer,shop)
  assert.equal((await move(o,shop,'ACCEPTED')).code,409)
  for(const actor of [other,foreign,rider]){
    assert.equal((await request(path(o),actor)).code,403)
    assert.equal((await move(o,actor,'ACCEPTED')).code,403)
  }
  assert.equal((await hook(event(o))).code,200)
  assert.equal((await move(o,customer,'ACCEPTED')).code,403)
  assert.equal((await move(o,shop,'UNKNOWN')).code,400)
  await ping(rider,near)
  const states=['PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED']
  const allowed={PLACED:['ACCEPTED','CANCELLED'],ACCEPTED:['READY','CANCELLED'],
    READY:['PICKED_UP','CANCELLED'],PICKED_UP:['DELIVERED'],DELIVERED:[],CANCELLED:[]}
  let checked=0
  for(const from of states){
    const current=from==='CANCELLED'?await advance(await paid(),customer,'CANCELLED'):o
    if(from==='READY'){
      assert.equal((await move(o,rider,'PICKED_UP')).code,403)
      const item=await offer(o)
      assert.equal((await request(claim(stranger,item),stranger,{})).code,404)
      await api(claim(rider,item),rider,{})
      assert.equal((await move(o,stranger,'PICKED_UP')).code,403)
      assert.equal((await move(o,shop,'PICKED_UP')).code,403)
      assert.equal((await move(o,rider,'CANCELLED')).code,403)
    }
    for(const to of states){
      if(allowed[from].includes(to))continue
      const actor=['PICKED_UP','DELIVERED'].includes(to)&&['READY','PICKED_UP','DELIVERED'].includes(from)?rider:shop
      const res=await move(current,actor,to)
      assert.equal(res.code,409,from+' -> '+to)
      checkOrder(await read(current),current,from)
      checked++
    }
    const next=allowed[from][0]
    if(next){
      if(admin)assert.equal((await move(current,admin,next)).code,403)
      const actor=['PICKED_UP','DELIVERED'].includes(next)?rider:shop
      const results=await Promise.all(Array.from({length:8},()=>move(current,actor,next)))
      assert.equal(results.filter(x=>x.code===200).length,1)
      assert.equal(results.filter(x=>x.code===409).length,7)
      checkOrder(await read(current),current,next)
      checked++
    }
  }
  assert.equal(checked,33)
  // Three remaining legal cancellation edges are exercised below.
})
test('cancellation windows, pending offer cleanup and assigned capacity release',async()=>{
  if(process.env.CI)assert.ok(admin)
  for(const actor of [customer,shop,admin].filter(Boolean)){
    const o=await place(customer,shop)
    await advance(o,actor,'CANCELLED')
    assert.equal((await hook(event(o))).code,409)
  }
  for(const actor of [shop,admin].filter(Boolean)){
    const o=await paid()
    await advance(o,shop,'ACCEPTED')
    assert.equal((await move(o,customer,'CANCELLED')).code,409)
    await advance(o,actor,'CANCELLED')
  }
  if(!admin)return
  await ping(rider,near)
  for(const mode of ['pending','assigned','picked']){
    const o=await paid()
    await advance(o,shop,'ACCEPTED')
    await advance(o,shop,'READY')
    const item=await offer(o)
    assert.equal((await move(o,customer,'CANCELLED')).code,409)
    assert.equal((await move(o,shop,'CANCELLED')).code,409)
    if(mode!=='pending')await api(claim(rider,item),rider,{})
    if(mode==='picked'){
      await advance(o,rider,'PICKED_UP')
      assert.equal((await move(o,admin,'CANCELLED')).code,409)
      await advance(o,rider,'DELIVERED')
      assert.equal((await move(o,admin,'CANCELLED')).code,409)
    }else{
      await advance(o,admin,'CANCELLED')
      assert.equal((await request(claim(rider,item),rider,{})).code,409)
      assert.equal((await inbox(rider)).length,0)
      assert.equal((await api('/riders/'+rider.id+'/route',rider)).stops.length,0)
    }
  }
})

test('signed receipts never expose customer or courier records, even on replay',async()=>{
  const o=await place(customer,shop)
  const raw=event(o)
  const first=await hook(raw)
  const second=await hook(raw)
  for(const r of [first,second]){
    assert.equal(r.code,200)
    assert.deepEqual(Object.keys(r.data).sort(),['duplicate','id','paid','status','total','updated_at'])
  }
})
test('a cancelled booking no longer grants rider access',async()=>{
  if(!admin)return
  await ping(rider,near)
  const o=await paid()
  await advance(o,shop,'ACCEPTED')
  await advance(o,shop,'READY')
  await api(claim(rider,await offer(o)),rider,{})
  await advance(o,admin,'CANCELLED')
  assert.equal((await request(path(o),rider)).code,403)
})
test('an aged GPS observation expires from discovery when it expires from tracking',async()=>{
  const here={lat:19,lng:77}
  const {riders:[sample,observer]}=await api('/eval/actors',null,
    {near:here,riders:2,restaurants:0,customers:0,rider_capacity:1})
  await ping(observer,here)
  const result=await ping(sample,{...here,timestamp:Date.now()-57000})
  assert.ok(result.applied)
  await sleep(3300)
  assert.equal((await api('/riders/'+sample.id+'/route',sample)).location,null)
  assert.deepEqual((await api('/riders/'+observer.id+'/nearby?radius_km=1',observer)).riders,[])
})

test('provider event IDs must be valid PostgreSQL text',async()=>{
  const o=await place(customer,shop)
  const raw=JSON.stringify({...JSON.parse(event(o)),id:'bad\u0000id'})
  assert.equal((await hook(raw)).code,400)
  assert.equal((await read(o)).paid,false)
  assert.equal((await read(o)).eta_seconds,null)
})

// Disposable Compose stack only. Includes worker shutdown and isolated fault injection.
import {execFileSync,execFile} from 'node:child_process'
import {promisify} from 'node:util'

import {ready,status} from '../scripts/client.mjs'

const docker=(...args)=>execFileSync('docker',['compose',...args],{encoding:'utf8',timeout:30000}).trim()
const sql=q=>docker('exec','-T','postgres','psql','-U','tomato','-d','tomato','-qAt','-v','ON_ERROR_STOP=1','-c',q)
const uuid=id=>{assert.match(id,/^[a-f0-9-]{36}$/);return "'"+id+"'"}
async function actors(lat,n,capacity=1){
  const near={lat,lng:75}
  const {riders,customers:[c],restaurants:[s]}=await api('/eval/actors',null,
    {near,riders:n,customers:1,restaurants:1,rider_capacity:capacity})
  return {near,riders,c,s}
}
async function until(fn,timeout=12000){
  const start=Date.now()
  do{
    const result=await fn()
    if(result)return result
    await sleep(120)
  }while(Date.now()-start<timeout)
  assert.fail('Condition did not become true within '+timeout+' ms')
}

test('slot provisioning waits for a concurrent capacity reduction',async()=>{
  const {riders:[r]}=await actors(59,1,2)
  const id=uuid(r.id)
  sql('DELETE FROM rider_slots WHERE rider_id='+id+' AND slot=2')
  const change=promisify(execFile)('docker',['compose','exec','-T','postgres','psql',
    '-U','tomato','-d','tomato','-v','ON_ERROR_STOP=1','-c',
    'BEGIN; UPDATE actors SET capacity=1 WHERE id='+id+'; SELECT pg_sleep(2); COMMIT'])
  await until(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE wait_event='PgSleep' AND query LIKE 'BEGIN; UPDATE actors%'")==='1')
  assert.throws(()=>sql('INSERT INTO rider_slots VALUES ('+id+',2)'),/Invalid rider slot/)
  await change
  assert.equal(sql('SELECT count(*) FROM rider_slots WHERE rider_id='+id),'1')
})

test('a queue delay longer than the relay lease does not starve valid work',async()=>{
  const {near,riders:[r],c,s}=await actors(60,1)
  docker('stop','-t','5','worker')
  try{
    await ping(r,near)
    const o=await ready(c,s)
    const id=uuid(o.id)
    const token=sql("INSERT INTO dispatch_jobs(order_id,due_at,lease_id,lease_until) VALUES ("+id+",'epoch',gen_random_uuid(),now()-interval '1 second') RETURNING lease_id")
    uuid(token)
    const job=JSON.stringify({order_id:o.id,lease_id:token,radius:5})
    docker('exec','-T','api','node','--input-type=module','-e',`
      import {lease,dispatch} from './dist/src/dispatch.js'
      import {redis} from './dist/src/geo.js'
      import {once} from 'node:events'
      import assert from 'node:assert/strict'
      if(redis.status!=='ready')await once(redis,'ready')
      const original=${job}
      assert.ok((await lease()).some(j=>j.order_id===original.order_id))
      await dispatch(original)
      await dispatch(original)
      process.exit(0)
    `)
    assert.equal(sql('SELECT count(*) FROM offers WHERE order_id='+id),'1')
    await status(o,admin,'CANCELLED')
  }finally{docker('start','worker')}
})
