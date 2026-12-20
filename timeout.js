import {isolated,api,near,ping,ready,inbox,claim,request,sleep} from './client.js'
import assert from 'node:assert/strict'
const close=await isolated()
try{
  const {riders:[a,b],customers:[c],restaurants:[s]}=await api('/eval/actors',null,
    {near,riders:2,restaurants:1,customers:1})
  await ping(a)
  await ping(b,{...near,lat:28.62})
  await ready(c,s)
  await sleep(500)
  const [offer]=await inbox(a)
  console.log('Offer remaining (ms)',offer.expires_at_ms-Date.now())
  await sleep(30200)
  assert.equal((await request(claim(a,offer),a,{})).code,409)
  assert.equal((await inbox(b))[0]?.order_id,offer.order_id)
  console.log('Late acceptance rejected and offer rotated')
}finally{await close()}
