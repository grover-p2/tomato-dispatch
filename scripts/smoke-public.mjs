import assert from 'node:assert/strict'
import {randomUUID,createHmac} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'

const origin=new URL(process.env.PUBLIC_URL||process.env.RENDER_EXTERNAL_URL||'')
assert.ok(origin.protocol==='https:'&&origin.pathname==='/'&&!origin.search&&!origin.hash&&
  !origin.username&&!origin.password&&/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(origin.hostname)&&
  !/\.(localhost|local|internal|test)$/i.test(origin.hostname),'A public HTTPS origin is required')
const secret=process.env.WEBHOOK_SECRET
assert.ok(secret,'Set WEBHOOK_SECRET in the environment')
const base=origin.origin
let stage='readiness'
async function send(path,actor,body,headers={},expected=200){
  const stream=path.endsWith('/track')
  const res=await fetch(base+path,{method:body===undefined?'GET':'POST',redirect:'error',
    headers:{...(actor?{Authorization:'Bearer '+actor.token}:{}),...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},
    body:typeof body==='string'?body:JSON.stringify(body),signal:AbortSignal.timeout(stream?45000:15000)})
  if(res.status!==expected)throw Error('HTTP '+res.status)
  return stream?res:res.json()
}
async function smoke(){
  console.log('PUBLIC_SMOKE start',base)
  const until=Date.now()+240000
  for(;;){
    try{
      assert.equal((await send('/ready')).ok,true)
      const root=await fetch(base+'/',{redirect:'manual',signal:AbortSignal.timeout(15000)})
      assert.equal(root.status,302)
      assert.equal(root.headers.get('location'),'/docs')
      break
    }catch(e){if(Date.now()>until)throw e;await sleep(4000)}
  }
  assert.equal((await send('/health')).ok,true)
  stage='documentation'
  const docs=await fetch(base+'/docs',{signal:AbortSignal.timeout(15000)})
  assert.ok(docs.ok&&new URL(docs.url).origin===base&&/swagger/i.test(await docs.text()))
  const spec=await send('/openapi.json')
  assert.ok(spec.paths['/api/eval/actors']&&spec.paths['/api/orders/{id}/track'])
  stage='actors'
  const near={lat:19+Math.random(),lng:72+Math.random()}
  const {riders:[r],customers:[c,d],restaurants:[s]}=await send('/api/eval/actors',null,
    {riders:1,customers:2,restaurants:1,rider_capacity:2,near})
  const rider='/api/riders/'+r.id
  const ping=offset=>send(rider+'/location',r,{...near,lat:near.lat+offset})
  await ping(0)
  stage='order and ownership'
  const order={restaurant_id:s.id,total:12900,delivery_location:{...near,lat:near.lat+.015}}
  const key={'Idempotency-Key':randomUUID()}
  const o=await send('/api/orders',c,order,key,201)
  const path='/api/orders/'+o.id
  assert.equal(o.status,'PLACED')
  assert.equal((await send('/api/orders',c,order,key)).id,o.id)
  await send(path,d,undefined,{},403)
  stage='signed payment'
  const raw=JSON.stringify({id:randomUUID(),type:'payment.succeeded',data:{order_id:o.id,amount:o.total}})
  const t=Math.floor(Date.now()/1000)
  const sig=createHmac('sha256',secret).update(t+'.'+raw).digest('hex')
  const pay=()=>send('/api/payments/webhook',null,raw,{'X-Signature':'t='+t+',v1='+sig})
  assert.equal((await pay()).paid,true)
  assert.equal((await pay()).duplicate,true)
  stage='dispatch'
  const change=(actor,status)=>send(path+'/status',actor,{status})
  await change(s,'ACCEPTED')
  await change(s,'READY')
  let offer
  for(let i=0;i<50&&!offer;i++){
    offer=(await send(rider+'/offers',r)).offers.find(x=>x.order_id===o.id)
    if(!offer)await sleep(350)
  }
  assert.ok(offer)
  assert.equal((await send(rider+'/offers/'+offer.offer_id+'/accept',r,{})).rider_id,r.id)
  stage='SSE and delivery'
  const res=await send(path+'/track',c)
  assert.match(res.headers.get('content-type'),/event-stream/)
  const reader=res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer=''
  async function waitFor(predicate){
    for(;;){
      while(!buffer.includes('\n\n')){
        const frame=await reader.read()
        assert.ok(!frame.done)
        buffer+=frame.value
      }
      const n=buffer.indexOf('\n\n'),line=buffer.slice(0,n)
      buffer=buffer.slice(n+2)
      if(!line.startsWith('data: '))continue
      const data=JSON.parse(line.slice(6))
      assert.equal(data.id,o.id)
      if(predicate(data))return data
    }
  }
  try{
    await waitFor(x=>x.status==='READY'&&x.rider_id===r.id)
    await change(r,'PICKED_UP')
    await ping(.005)
    const moved=await waitFor(x=>x.status==='PICKED_UP'&&Math.abs(x.location?.lat-near.lat-.005)<1e-6)
    assert.ok(moved.eta_seconds>0)
    const support=await send('/api/support/ask',c,{order_id:o.id,question:'Where is my order?'})
    assert.equal(support.status,'PICKED_UP')
    await change(r,'DELIVERED')
    await waitFor(x=>x.status==='DELIVERED'&&x.eta_seconds===0)
  }finally{await reader.cancel()}
  assert.equal((await send(path,c)).status,'DELIVERED')
  console.log('PUBLIC_SMOKE PASS',base,'docs auth payment replay dispatch SSE support DELIVERED')
}
try{await smoke()}catch(e){
  console.error('PUBLIC_SMOKE FAIL',stage,e.name,/^HTTP \d+$/.test(e.message)?e.message:'')
  process.exitCode=1
}
