import {test} from 'node:test'
import assert from 'node:assert/strict'
import {api,ready,ping,inbox,sleep,claim} from '../scripts/client.mjs'

test('no assignment after 60s silence, restore availability by ping',{timeout:80000},async()=>{
  const near={lat:34,lng:77}
  const {riders:[a],customers:[c],restaurants:[s]}=await api('/eval/actors',null,
    {riders:1,restaurants:1,customers:1,near,rider_capacity:2})
  const sent=Date.now()-1000
  await ping(a,{...near,timestamp:sent})
  const first=await ready(c,s)
  for(let i=0;i<60&&!(await inbox(a)).length;i++)await sleep(100)
  const [offer]=await inbox(a)
  await api(claim(a,offer),a,{})
  await sleep(30000)
  assert.equal((await ping(a,{...near,timestamp:sent-500})).applied,false)
  await sleep(30500)
  assert.equal((await ping(a,{...near,timestamp:sent})).applied,false)
  const stale=await api('/orders/'+first.id,c)
  assert.equal(stale.location,null)
  assert.equal(stale.eta_seconds,null)
  const ask=question=>api('/support/ask',c,{order_id:first.id,question})
  const missing=await ask('where is my order?')
  assert.equal(missing.eta_seconds,null)
  assert.match(missing.answer,/location is unavailable/)
  assert.match(missing.answer,/estimate is unavailable/)
  assert.equal((await ask('why is it late?')).delay_reason,'RIDER_OFFLINE')
  const queued=await ready(c,s)
  await sleep(1200)
  assert.equal((await inbox(a)).length,0)
  assert.equal((await ping(a,{...near,timestamp:Date.now()})).applied,true)
  assert.ok((await api('/orders/'+first.id,c)).location)
  for(let i=0;i<60&&!(await inbox(a)).length;i++)await sleep(100)
  assert.equal((await inbox(a))[0].order_id,queued.id)
})
