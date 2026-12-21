// Disposable Compose stack only. Includes worker shutdown and isolated fault injection.
import {execFileSync} from 'node:child_process'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {api,request,ready,ping,inbox,claim,sleep,status} from '../scripts/client.mjs'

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
async function offer(r,o){
  return until(async()=>(await inbox(r)).find(x=>x.order_id===o.id))
}
const admin={token:process.env.ADMIN_TOKEN}
async function race(path,r,body,i){
  if(i%2===0||!process.env.SECOND_API)return (await request(path,r,body)).code
  const res=await fetch(process.env.SECOND_API+'/api'+path,{method:'POST',body:JSON.stringify(body),
    headers:{authorization:'Bearer '+r.token,'content-type':'application/json'}})
  await res.text()
  return res.status
}

test('40 simultaneous READY orders, 8 slots, 240 accepts across API processes',async()=>{
  const {near,riders,c,s}=await actors(37,4,2)
  await Promise.all(riders.map((r,i)=>ping(r,{...near,lat:37+i/1000})))
  const orders=await Promise.all(Array.from({length:40},()=>ready(c,s)))
  const bookings=await until(async()=>{
    const all=(await Promise.all(riders.map(async r=>(await inbox(r)).map(f=>({r,f}))))).flat()
    assert.ok(all.length<=8)
    return all.length===8&&all
  })
  assert.equal(new Set(bookings.map(x=>x.f.order_id)).size,8)
  const results=await Promise.all(bookings.flatMap(({r,f})=>
    Array.from({length:30},(_,i)=>race(claim(r,f),r,{},i))))
  assert.equal(results.filter(x=>x===200).length,8)
  assert.equal(results.filter(x=>x===409).length,232)
  const filter='order_id IN (SELECT id FROM orders WHERE customer_id='+uuid(c.id)+')'
  assert.equal(sql("SELECT count(*) FROM offers WHERE state='ACCEPTED' AND "+filter),'8')
  assert.equal(sql("SELECT count(*) FROM offers WHERE state='PENDING' AND "+filter),'0')
  const first=bookings[0]
  const order=orders.find(o=>o.id===first.f.order_id)
  await status(order,first.r,'PICKED_UP')
  const terminate=async(o,user,target)=>{
    const codes=await Promise.all(Array.from({length:20},(_,i)=>
      race('/orders/'+o.id+'/status',user,{status:target},i)))
    assert.equal(codes.filter(x=>x===200).length,1)
    assert.equal(codes.filter(x=>x===409).length,19)
  }
  await terminate(order,first.r,'DELIVERED')
  await until(async()=>(await inbox(first.r)).length===1)
  const second=bookings.find(x=>x.r.id===first.r.id&&x.f.order_id!==order.id)
  await terminate({id:second.f.order_id},admin,'CANCELLED')
  await until(async()=>(await inbox(first.r)).length===2)
  assert.equal(sql("SELECT count(*) FROM offers WHERE state IN ('ACCEPTED','PENDING') AND "+filter),'8')
  await Promise.all(orders.filter(o=>![order.id,second.f.order_id].includes(o.id))
    .map(o=>status(o,admin,'CANCELLED')))
  assert.equal(sql("SELECT count(*) FROM offers WHERE state IN ('ACCEPTED','PENDING') AND "+filter),'0')
})

test('retry empty fleet, revoke silent reservation, reject old and wrong riders',async()=>{
  const {near,riders:[a,b],c,s}=await actors(39,2)
  const o=await ready(c,s)
  await sleep(1100)
  assert.equal(sql('SELECT count(*) FROM offers WHERE order_id='+uuid(o.id)),'0')
  await ping(a,near)
  const first=await offer(a,o)
  await ping(b,{...near,lat:39.01})
  assert.equal((await request(claim(b,first),b,{})).code,404)
  docker('exec','-T','redis','redis-cli','DEL','fix:'+a.id)
  assert.equal((await request(claim(a,first),a,{})).code,409)
  const next=await offer(b,o)
  assert.equal((await api('/support/ask',c,{order_id:o.id,question:'why late?'})).delay_reason,'UNKNOWN')
  assert.equal(sql('SELECT state FROM offers WHERE id='+uuid(first.offer_id)),'EXPIRED')
  await ping(a,near)
  const results=await Promise.all([request(claim(a,first),a,{}),request(claim(b,next),b,{})])
  assert.deepEqual(results.map(x=>x.code),[409,200])
  await status(o,admin,'CANCELLED')
})

test('duplicate queue messages, abandoned lease and acceptance with the timeout worker stopped',{timeout:105000},async()=>{
  const {near,riders:[a,b],c,s}=await actors(41,2)
  await ping(a,near)
  await ping(b,{...near,lat:41.01})
  docker('stop','-t','5','worker')
  try{
    const o=await ready(c,s)
    const abandoned=await ready(c,s)
    const token=sql(`INSERT INTO dispatch_jobs(order_id,lease_id,lease_until)
      VALUES(${uuid(o.id)},gen_random_uuid(),clock_timestamp()+interval '15 seconds') RETURNING lease_id`)
    sql(`INSERT INTO dispatch_jobs(order_id,lease_id,lease_until)
      VALUES(${uuid(abandoned.id)},gen_random_uuid(),clock_timestamp()+interval '4 seconds')`)
    uuid(token)
    const job={order_id:o.id,lease_id:token,radius:5}
    docker('exec','-T','api','node','--input-type=module','-e',`
      import {Queue} from 'bullmq'
      const q=new Queue('dispatch',{connection:{url:process.env.REDIS_URL}})
      await q.addBulk(Array.from({length:40},()=>({name:'offer',data:${JSON.stringify(job)},opts:{removeOnComplete:true}})))
      await q.close()`)
    docker('start','worker')
    const f=await offer(a,o)
    await offer(b,abandoned)
    assert.equal(sql('SELECT count(*) FROM offers WHERE order_id='+uuid(o.id)),'1')
    await status(abandoned,admin,'CANCELLED')
    docker('stop','-t','5','worker')
    await sleep(Math.max(0,Date.parse(f.expires_at)-Date.now()+300))
    await ping(a,near)
    await ping(b,{...near,lat:41.01})
    const old=uuid(f.offer_id)
    assert.equal(sql("SELECT state FROM offers WHERE expires_at<=clock_timestamp() AND id="+old),'PENDING')
    assert.equal((await inbox(a)).length,0)
    assert.equal((await request(claim(a,f),a,{})).code,409)
    assert.equal((await api('/orders/'+o.id,c)).rider_id,null)
    docker('start','worker')
    const rotated=await offer(b,o)
    assert.equal(sql('SELECT state FROM offers WHERE id='+old),'EXPIRED')
    const codes=await Promise.all(Array.from({length:40},(_,i)=>
      race(i%2?claim(a,f):claim(b,rotated),i%2?a:b,{},i)))
    assert.equal(codes.filter(x=>x===200).length,1)
    assert.equal(codes.filter(x=>x===409).length,39)
    assert.equal((await api('/orders/'+o.id,c)).rider_id,b.id)
    await status(o,admin,'CANCELLED')
  }finally{docker('start','worker')}
})

test('exhausted BullMQ attempts retain the durable schedule',async()=>{
  const {near,riders:[a],c,s}=await actors(43,1)
  const o=await ready(c,s)
  const id=uuid(o.id)
  // Only this test order fails. Leave production code and other jobs unchanged.
  sql(`CREATE FUNCTION test_reject_offer() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'Transient test failure'; END $$;
       CREATE TRIGGER dispatch_fault BEFORE INSERT ON offers FOR EACH ROW
       WHEN (NEW.order_id=${id}::uuid) EXECUTE FUNCTION test_reject_offer()`)
  try{
    await ping(a,near)
    await until(()=>Number(sql('SELECT failures FROM dispatch_jobs WHERE order_id='+id))>0)
    assert.equal(sql('SELECT count(*) FROM offers WHERE order_id='+id),'0')
  }finally{
    sql('DROP TRIGGER dispatch_fault ON offers; DROP FUNCTION test_reject_offer()')
  }
  const f=await offer(a,o)
  const results=await Promise.all([
    request(claim(a,f),a,{}),request('/orders/'+o.id+'/status',admin,{status:'CANCELLED'})])
  assert.ok([200,409].includes(results[0].code))
  assert.equal(results[1].code,200)
  assert.equal((await api('/orders/'+o.id,c)).status,'CANCELLED')
  assert.equal(sql("SELECT count(*) FROM offers WHERE state IN ('ACCEPTED','PENDING') AND order_id="+id),'0')
  assert.equal((await request(claim(a,f),a,{})).code,409)
})
