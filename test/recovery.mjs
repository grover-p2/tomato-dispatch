// CI only. Use a fresh, isolated Compose project. This test pauses its workers.
import {execFileSync} from 'node:child_process'
import {api,ready,ping,inbox,sleep,request} from '../scripts/client.mjs'
import assert from 'node:assert/strict'
const compose=(...args)=>execFileSync('docker',['compose',...args],{encoding:'utf8'}).trim()
const cache=(...args)=>compose('exec','-T','redis','redis-cli',...args)
const sql=statement=>compose('exec','-T','postgres','psql','-U','tomato','-d','tomato','-At','-v','ON_ERROR_STOP=1','-c',statement)
const near={lat:32,lng:77}
const {riders:[r],customers:[c],restaurants:[s]}=await api('/eval/actors',null,
  {riders:1,customers:1,restaurants:1,near,rider_capacity:2})
await ping(r,{lat:32.06,lng:77}) // 6.7 km, outside default but inside surge radius
const ttl=Number(cache('TTL','fix:'+r.id))
assert.ok(ttl>50&&ttl<=60)
compose('stop','-t','5','worker')
try{
  const orders=await Promise.all(Array.from({length:22},()=>ready(c,s)))
  assert.equal(sql("SELECT count(*) FROM order_outbox e JOIN orders o ON e.order_id=o.id WHERE o.customer_id='"+c.id+"' AND e.processed_at IS NULL"),'22')
  assert.equal(sql("SELECT count(*) FROM dispatch_jobs j JOIN orders o ON j.order_id=o.id WHERE o.customer_id='"+c.id+"'"),'0')
  console.log('22 durable events, zero dispatch jobs while workers stopped.')
  assert.equal(new Set(orders.map(o=>o.id)).size,22)
  assert.equal((await inbox(r)).length,0)
}finally{
  compose('start','worker')
}
for(let i=0;i<100&&(await inbox(r)).length<2;i++)await sleep(100)
assert.equal((await inbox(r)).length,2)
assert.equal(sql("SELECT count(*) FROM order_outbox e JOIN orders o ON e.order_id=o.id WHERE o.customer_id='"+c.id+"' AND e.processed_at IS NOT NULL"),'22')
console.log('Queued orders survived worker stop. Surge assigned two slots beyond 5 km.')
cache('SET','rate:v2:'+r.id+':GET:/api/riders/:id/offers','1800','EX','2')
assert.equal((await request('/riders/'+r.id+'/offers',r)).code,429)
console.log('Shared request limit returned 429.')


