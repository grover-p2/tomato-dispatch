// CI only. Use a fresh, isolated Compose project. This test pauses its workers.
import {execFileSync} from 'node:child_process'
import {api,ready,ping,inbox,sleep,request} from '../scripts/client.mjs'
import assert from 'node:assert/strict'
const compose=(...args)=>execFileSync('docker',['compose',...args],{encoding:'utf8'}).trim()
const cache=(...args)=>compose('exec','-T','redis','redis-cli',...args)
const near={lat:32,lng:77}
const {riders:[r],customers:[c],restaurants:[s]}=await api('/eval/actors',null,
  {riders:1,customers:1,restaurants:1,near,rider_capacity:2})
await ping(r,{lat:32.06,lng:77}) // 6.7 km, outside default but inside surge radius
const ttl=Number(cache('TTL','fix:'+r.id))
assert.ok(ttl>50&&ttl<=60)
compose('stop','-t','5','worker')
try{
  await Promise.all(Array.from({length:22},()=>ready(c,s)))
  assert.equal((await inbox(r)).length,0)
}finally{
  compose('start','worker')
}
for(let i=0;i<100&&(await inbox(r)).length<2;i++)await sleep(100)
assert.equal((await inbox(r)).length,2)
console.log('Queued orders survived worker stop. Surge assigned two slots beyond 5 km.')
cache('SET','rate:'+r.id,'1200','EX','2')
assert.equal((await request('/riders/'+r.id+'/offers',r)).code,429)
console.log('Shared request limit returned 429.')
