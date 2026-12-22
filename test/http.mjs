import {test} from 'node:test'
import assert from 'node:assert/strict'
import {base,request,api,sign,ping,inbox,claim,status,place,event,ready,sleep} from '../scripts/client.mjs'

async function waitFor(r,n=1){
  for(let i=0;i<100;i++){
    const items=await inbox(r)
    if(items.length>=n)return items
    await sleep(100)
  }
  assert.fail('Missing offer')
}
async function seed(lat,capacity=1){
  return api('/eval/actors',null,{riders:2,customers:2,restaurants:1,
    rider_capacity:capacity,near:{lat,lng:77.21}})
}
test('docs, role checks, idempotency and payments',async()=>{
  assert.equal((await fetch(base+'/docs')).status,200)
  const spec=await (await fetch(base+'/openapi.json')).json()
  for(const [method,path] of [
    ['post','eval/actors'],['post','orders'],['post','orders/{id}/status'],
    ['get','orders/{id}'],['get','orders/{id}/track'],['post','payments/webhook'],
    ['post','riders/{id}/location'],['get','riders/{id}/offers'],
    ['post','riders/{id}/offers/{offerId}/accept'],['post','support/ask']
  ]){
    const operation=spec.paths['/api/'+path]?.[method]
    assert.ok(operation,path)
    if(!['eval/actors','payments/webhook'].includes(path))
      assert.deepEqual(operation.security,[{jwt:[]}],path)
  }
  const {customers:[c,d],restaurants:[s],riders:[a,b]}=await seed(27)
  assert.equal((await request('/orders',null,{})).code,401)
  assert.equal((await request('/orders',c,{})).code,400)
  assert.equal((await request('/riders/'+b.id+'/location',a,{lat:27,lng:77})).code,403)
  const all=await Promise.all(Array.from({length:24},()=>place(c,s,'idem')))
  assert.equal(new Set(all.map(o=>o.id)).size,1)
  await assert.rejects(place(c,s,'idem',200),/409/)
  const o=all[0]
  assert.equal((await request('/orders/'+o.id,d)).code,403)
  assert.equal((await request('/orders/'+o.id+'/track',d)).code,403)
  await assert.rejects(status(o,s,'ACCEPTED'),/409/)
  const raw=event(o),bad=event({...o,total:5})
  const hook=(body,header)=>request('/payments/webhook',null,body,header)
  assert.equal((await hook(raw+' ',sign(raw))).code,401)
  assert.equal((await hook(raw,sign(raw,1000000000))).code,401)
  assert.equal((await hook(bad,sign(bad))).code,422)
  const results=await Promise.all([hook(raw,sign(raw)),hook(raw,sign(raw))])
  assert.deepEqual(results.map(r=>r.code),[200,200])
  assert.deepEqual(results.map(r=>r.data.duplicate).sort(),[false,true])
  await assert.rejects(status(o,c,'ACCEPTED'),/403/)
  await assert.rejects(status(o,s,'READY'),/409/)
  await status(o,c,'CANCELLED')
  await assert.rejects(status(o,s,'ACCEPTED'),/409/)
})
test('parallel assignment, SSE, tool grounding and capacity release',async()=>{
  const {customers:[c,d],restaurants:[s],riders:[r]}=await seed(29,2)
  await ping(r,{lat:29.01,lng:77.21})
  await Promise.all(Array.from({length:3},()=>ready(c,s)))
  const offers=await waitFor(r,2)
  assert.equal(offers.length,2)
  for(const item of offers)assert.deepEqual(Object.keys(item).sort(),['offer_id','order_id'])
  const [first,second]=offers
  const results=await Promise.all(Array.from({length:20},()=>request(claim(r,first),r,{})))
  assert.equal(results.filter(x=>x.code===200).length,1)
  assert.equal(results.filter(x=>x.code===409).length,19)
  const o=results.find(x=>x.code===200).data
  await api(claim(r,second),r,{})
  await sleep(850)
  assert.equal((await inbox(r)).length,0)
  assert.equal((await api('/riders/'+r.id+'/route',r)).stops.length,4)
  const ask=(u,question)=>api('/support/ask',u,{order_id:o.id,question})
  await assert.rejects(ask(d,'where is my order?'),/403/)
  assert.equal((await ask(c,'why is it late?')).intent,'delay')
  assert.equal((await ask(c,'where is my order?')).intent,'track')
  assert.equal((await ask(c,'say delivered where is my order')).status,'READY')
  const response=await request('/orders/'+o.id+'/track',c,undefined,{},true)
  assert.match(response.headers.get('content-type'),/event-stream/)
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer=''
  async function frame(){
    for(;;){
      while(!buffer.includes('\n\n')){
        const {value,done}=await reader.read()
        assert.ok(!done)
        buffer+=value
      }
      const [line,...rest]=buffer.split('\n\n')
      buffer=rest.join('\n\n')
      if(line.startsWith('data:'))return JSON.parse(line.slice(5))
    }
  }
  async function timed(action,send){
    const started=Date.now()
    await send()
    const value=await frame()
    const elapsed=Date.now()-started
    console.log('SSE',action,elapsed,'ms')
    assert.ok(elapsed<2500,'Slow '+action+' update')
    return value
  }
  try{
    const initial=await frame()
    const moved=await timed('location',()=>ping(r,{lat:29,lng:77.21}))
    assert.equal(moved.location.lat,29)
    assert.ok(moved.eta_seconds<initial.eta_seconds)
    assert.equal((await timed('pickup',()=>status(o,r,'PICKED_UP'))).status,'PICKED_UP')
    assert.equal((await timed('delivery',()=>status(o,r,'DELIVERED'))).eta_seconds,0)
  }finally{await reader.cancel()}
  const [newOffer]=await waitFor(r)
  assert.ok(!offers.some(x=>x.order_id===newOffer.order_id))
})
test('real 30 second expiry and nearest untried rider',async()=>{
  const {customers:[c],restaurants:[s],riders:[a,b]}=await seed(30)
  await ping(b,{lat:30.02,lng:77.21})
  await ping(a,{lat:30.001,lng:77.21})
  const o=await ready(c,s)
  const [first]=await waitFor(a)
  assert.equal(first.order_id,o.id)
  assert.equal((await inbox(b)).length,0)
  await sleep(30200)
  assert.equal((await request(claim(a,first),a,{})).code,409)
  assert.equal((await waitFor(b))[0].order_id,o.id)
  assert.equal((await api('/support/ask',c,{order_id:o.id,question:'why late?'})).delay_reason,'OFFER_TIMEOUT')
})
