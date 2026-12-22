import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {api,base,ping,inbox,claim,status,ready,sleep} from '../scripts/client.mjs'

const remote=process.env.SECOND_API||base
const near={lat:46,lng:75}
async function setup(point=near){
  const {customers:[c,d],restaurants:[s],riders:[a,b]}=await api('/eval/actors',null,
    {riders:2,restaurants:1,customers:2,near:point,rider_capacity:2})
  const create=user=>api('/orders',user,{restaurant_id:s.id,total:500,
    delivery_location:{lat:46.02,lng:75}},{'Idempotency-Key':randomUUID()})
  return {c,d,s,a,b,o:await create(c),other:await create(d)}
}
async function open(o,user,expected=200,origin=remote,pathId=o.id){
  const res=await fetch(origin+'/api/orders/'+pathId+'/track',{
    headers:user?{Authorization:'Bearer '+user.token,Accept:'text/event-stream'}:{},
    signal:AbortSignal.timeout(45000)})
  assert.equal(res.status,expected)
  if(expected!==200){assert.equal((await res.json()).error.code,expected);return}
  assert.match(res.headers.get('content-type'),/^text\/event-stream/)
  assert.match(res.headers.get('cache-control'),/no-store/)
  const reader=res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer=''
  async function next(){
    while(!buffer.includes('\n\n')){
      const {done,value}=await reader.read()
      if(done)return null
      buffer+=value
    }
    const i=buffer.indexOf('\n\n'),line=buffer.slice(0,i)
    buffer=buffer.slice(i+2)
    if(!line.startsWith('data: '))return line
    const x=JSON.parse(line.slice(6))
    console.log('Stream update',Date.now(),x.status,x.location_status)
    assert.equal(x.id,o.id)
    assert.equal(x.total,500)
    assert.deepEqual(Object.keys(x).sort(),['eta_seconds','eta_source','id','location','location_status','paid','rider_id','status','total'])
    return x
  }
  assert.equal(await next(),'retry: 3000')
  return {next,close:()=>reader.cancel()}
}
async function accept(r,o){
  for(let i=0;i<100;i++){
    const offer=(await inbox(r)).find(f=>f.order_id===o.id)
    if(offer)return api(claim(r,offer),r,{})
    await sleep(100)
  }
  assert.fail('No matching offer')
}
test('customer-only tracking, cross-API status and GPS, ETA legs, reconnect and EOF',async()=>{
  const {c,d,s,a,b,o,other}=await setup()
  await open(o,null,401)
  for(const user of [d,s,a,...(process.env.ADMIN_TOKEN?[{token:process.env.ADMIN_TOKEN}]:[])])
    await open(o,user,403)
  const start=Date.now()
  const stream=await open(o,c,200,remote,o.id.toUpperCase())
  try{
    const first=await stream.next()
    assert.equal(first.status,'PLACED')
    assert.equal(first.eta_seconds,null)
    assert.equal(first.eta_source,null)
    assert.equal(first.location_status,'unassigned')
    assert.ok(Date.now()-start<2500)
    await status(other,d,'CANCELLED')
    await ping(a,{lat:45.99,lng:75})
    const changedAt=Date.now()
    await ready(c,s,o)
    let state
    do{state=await stream.next();assert.ok(state?.status)}while(state.status!=='READY')
    assert.ok(Date.now()-changedAt<3000)
    assert.equal(state.rider_id,null)
    assert.equal(state.eta_seconds,null)
    assert.equal(state.eta_source,null)
    await accept(a,o)
    const assigned=await stream.next()
    assert.equal(assigned.rider_id,a.id)
    assert.equal(assigned.location_status,'live')
    assert.equal(assigned.eta_source,'distance_estimate')
    // 1.112 km to shop + 120s pickup + 2.224 km to destination.
    assert.equal(assigned.eta_seconds,251+120+501)
    await open(o,a,403)
    await ping(b,{lat:46.03,lng:75})
    const sent=Date.now()
    await ping(a,near)
    const moved=await stream.next()
    assert.equal(moved.location.lat,46)
    assert.equal(moved.eta_seconds,621)
    console.log('Cross-instance GPS ms',Date.now()-sent)
    assert.ok(Date.now()-sent<2500)
  }finally{await stream.close()}
  await status(o,a,'PICKED_UP')
  const resumed=await open(o,c,200,base)
  try{
    const fresh=await resumed.next()
    assert.equal(fresh.status,'PICKED_UP')
    assert.equal(fresh.eta_seconds,501)
    await ping(a,{lat:46.01,lng:75})
    assert.equal((await resumed.next()).eta_seconds,251)
    await status(o,a,'DELIVERED')
    const end=await resumed.next()
    assert.equal(end.status,'DELIVERED')
    assert.equal(end.location,null)
    assert.equal(end.eta_seconds,0)
    assert.equal(await resumed.next(),null)
  }finally{await resumed.close()}
  const cancelled=await open(other,d)
  assert.equal((await cancelled.next()).status,'CANCELLED')
  assert.equal(await cancelled.next(),null)
})

test('heartbeat, stale observation, recovery, and privacy on a shared rider',async()=>{
  const near={lat:47,lng:75}
  const {c,d,s,a,o,other}=await setup(near)
  // The buffered observation has 25 seconds of freshness. No further ping until expiry.
  const observed=Date.now()-35000
  await ping(a,{...near,timestamp:observed})
  await ready(c,s,o)
  await accept(a,o)
  await ready(d,s,other)
  await accept(a,other)
  const stream=await open(o,c)
  try{
    const first=await stream.next()
    assert.equal(first.location_status,'live')
    for(const id of [other.id,d.id,c.token])assert.ok(!JSON.stringify(first).includes(id))
    assert.equal((await ping(a,{lat:46.5,lng:75,timestamp:observed-100})).applied,false)
    assert.equal(await stream.next(),': heartbeat')
    const stale=await stream.next()
    assert.equal(stale.location_status,'unavailable')
    assert.equal(stale.location,null)
    assert.equal(stale.eta_seconds,null)
    assert.equal(stale.eta_source,null)
    await ping(a,near)
    const recovered=await stream.next()
    assert.equal(recovered.location_status,'live')
    assert.ok(recovered.eta_seconds>0)
  }finally{await stream.close()}
  for(const order of [o,other]){
    await status(order,a,'PICKED_UP')
    await status(order,a,'DELIVERED')
  }
})
