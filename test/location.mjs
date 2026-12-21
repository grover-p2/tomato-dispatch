import test from 'node:test'
import assert from 'node:assert/strict'
import {api,request,ping,ready,sleep,inbox} from '../scripts/client.mjs'

const near={lat:18,lng:78}
const {riders:[origin,a,b,c,outside],customers:[customer],restaurants:[shop]}=
  await api('/eval/actors',null,{riders:5,customers:1,restaurants:1,near,rider_capacity:1})
const location=r=>'/riders/'+r.id+'/location'
const nearby=(r,km)=>'/riders/'+r.id+'/nearby?radius_km='+km
const position=async r=>(await api('/riders/'+r.id+'/route',r)).location
const point=offset=>({...near,lat:near.lat+offset})

test('GPS validation, user ID scope and Redis coordinate bounds',async()=>{
  assert.equal((await request(location(a),null,near)).code,401)
  assert.equal((await request(location(a),b,near)).code,403)
  assert.equal((await request(location(a),customer,near)).code,403)
  assert.equal((await request(nearby(a,1),b)).code,403)
  assert.equal((await request(nearby(a,1),a)).code,409)
  for(const bad of [{},{lat:1},{lng:1},{lat:86,lng:0},{lat:-91,lng:2},
    {lat:0,lng:181},{lat:0,lon:-181},{lat:null,lng:0},{lat:'18',lng:78},
    {...near,lon:78},{...near,timestamp:'yesterday'},{...near,timestamp:Date.now()+60000}]){
    assert.equal((await request(location(a),a,bad)).code,400,JSON.stringify(bad))
  }
  assert.equal(await position(a),null)
  assert.equal((await request(nearby(a,1)+'&extra=1',a)).code,400)
  for(const radius of [0,-1,101,'NaN'])assert.equal((await request(nearby(a,radius),a)).code,400)
})

test('timestamp comparisons serialize concurrent fixes, including across API instances',async()=>{
  const t=Date.now()-10000
  const first=await ping(a,{lat:18,lon:78,timestamp:new Date(t).toISOString()})
  assert.equal(first.applied,true)
  const before=await position(a)
  for(const timestamp of [t-1,t,Math.floor((t-2000)/1000)]){
    const result=await ping(a,{...point(1),timestamp})
    assert.equal(result.applied,false)
    assert.deepEqual(await position(a),before)
  }
  const responses=await Promise.all(Array.from({length:40},async(_,i)=>{
    const sample={...point(i/10000),timestamp:t+100+i}
    if(process.env.DISABLED_URL&&i%2){
      const res=await fetch(process.env.DISABLED_URL+'/api'+location(a),{method:'POST',
        headers:{Authorization:'Bearer '+a.token,'Content-Type':'application/json'},body:JSON.stringify(sample)})
      assert.equal(res.status,200)
      return res.json()
    }
    return ping(a,sample)
  }))
  assert.equal(responses[39].applied,true)
  const latest=await position(a)
  assert.equal(latest.observed_at,t+139)
  assert.equal(latest.lat,point(39/10000).lat)
  assert.ok(latest.at>=first.last_seen)
  assert.equal((await ping(a,{...near,timestamp:Math.floor(Date.now()/1000)})).applied,true)
})

test('radius filtering, sorted distance, self exclusion, movement and closest dispatch',async()=>{
  await ping(origin,near)
  await ping(c,point(0.009))
  await ping(a,point(0.001))
  await ping(b,point(0.004))
  await ping(outside,point(0.1))
  const find=async km=>(await api(nearby(origin,km),origin)).riders
  assert.deepEqual((await find(2)).map(r=>r.id),[a.id,b.id,c.id])
  assert.deepEqual((await find(0.2)).map(r=>r.id),[a.id])
  assert.ok(Math.abs((await find(1))[0].distance_km-0.1112)<0.001)
  await ping(b,point(0.0005))
  assert.deepEqual((await find(2)).map(r=>r.id),[b.id,a.id,c.id])
  await ping(origin,point(0.2))
  const order=await ready(customer,shop)
  for(let i=0;i<80&&!(await inbox(b)).length;i++)await sleep(100)
  assert.equal((await inbox(b))[0]?.order_id,order.id)
  for(const r of [origin,a,c,outside])assert.equal((await inbox(r)).length,0)
})


