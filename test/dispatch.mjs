// Disposable Compose stack only. Includes worker shutdown and isolated fault injection.
import {execFileSync,execFile} from 'node:child_process'
import {promisify} from 'node:util'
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
  assert.equal((await request('/ops/dispatch',c)).code,403)
  const pressure=await until(async()=>{
    const x=await api('/ops/dispatch',admin)
    return x.capacity_blocked>=32&&x
  })
  assert.ok(pressure.unassigned_ready>=40&&pressure.pending_offers>=8&&pressure.oldest_ready_seconds>0)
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
  assert.ok((await api('/ops/dispatch',admin)).no_nearby_riders>0)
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
    const old=uuid(f.offer_id)
    // The request starts before expiry. Force its UPDATE to run after the deadline.
    const remaining=Number(sql('SELECT extract(epoch FROM expires_at-clock_timestamp())*1000 FROM offers WHERE id='+old))
    assert.ok(remaining>3000)
    await sleep(remaining-3000)
    await ping(a,near)
    await ping(b,{...near,lat:41.01})
    const locker=promisify(execFile)('docker',['compose','exec','-T','postgres','psql',
      '-U','tomato','-d','tomato','-v','ON_ERROR_STOP=1','-c',`
      BEGIN; SELECT id FROM offers WHERE id=${old} FOR UPDATE;
      SELECT pg_sleep_until(expires_at) FROM offers WHERE id=${old};
      COMMIT;`],{timeout:10000})
    await until(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE wait_event='PgSleep' AND query LIKE '%pg_sleep_until%'")==='1',2500)
    assert.equal(sql("SELECT expires_at>clock_timestamp() FROM offers WHERE id="+old),'t')
    const boundary=request(claim(a,f),a,{})
    await until(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FROM offers WHERE id=%FOR UPDATE%'")!=='0',2200)
    await locker
    const late=await boundary
    assert.equal(late.code,409)
    assert.match(late.data.error.message,/expired/i)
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

test('last free slot under contention, wrong rider and explicit rejection',async()=>{
  const {near,riders:[a,b],s,c}=await actors(54,2,2)
  await ping(a,near)
  const held=await ready(c,s)
  await api(claim(a,await offer(a,held)),a,{})
  const waiting=await Promise.all(Array.from({length:24},()=>ready(c,s)))
  const [candidate]=await until(async()=>{
    const offers=await inbox(a)
    assert.ok(offers.length<=1)
    return offers.length&&offers
  })
  assert.ok(waiting.some(o=>o.id===candidate.order_id))
  const reject=claim(a,candidate).replace('/accept','/reject')
  assert.equal((await request(reject,b,{})).code,403)
  assert.equal((await request(reject.replace(a.id,b.id),b,{})).code,404)
  assert.equal((await request('/riders/'+a.id+'/offers',b)).code,403)
  const rejectCodes=await Promise.all(Array.from({length:16},(_,i)=>race(reject,a,{},i)))
  assert.equal(rejectCodes.filter(x=>x===200).length,1)
  assert.equal(rejectCodes.filter(x=>x===409).length,15)
  assert.equal((await request(claim(a,candidate),a,{})).code,409)
  await until(async()=>(await inbox(a)).length===1)
  const load=()=>sql("SELECT count(*) FROM offers WHERE rider_id="+uuid(a.id)+" AND state IN ('PENDING','ACCEPTED')")
  assert.equal(load(),'2')
  await Promise.all([...waiting,held].map(o=>status(o,admin,'CANCELLED')))
  assert.equal(load(),'0')
})

test('cancellation waits for an in-flight reservation and releases it once',async()=>{
  const {near,riders:[r],c,s}=await actors(56,1)
  const o=await ready(c,s)
  const id=uuid(o.id)
  sql(`CREATE FUNCTION qa_pause_offer() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(2.5); RETURN NEW; END $$;
    CREATE TRIGGER qa_pause BEFORE INSERT ON offers FOR EACH ROW
    WHEN (NEW.order_id=${id}::uuid) EXECUTE FUNCTION qa_pause_offer()`)
  try{
    await ping(r,near)
    await until(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE wait_event='PgSleep' AND query LIKE '%INSERT INTO offers%'")==='1')
    const cancellation=status(o,admin,'CANCELLED')
    await until(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FROM orders WHERE id=%FOR UPDATE%'")!=='0',2000)
    assert.equal((await cancellation).status,'CANCELLED')
    assert.equal(sql("SELECT state FROM offers WHERE order_id="+id),'CANCELLED')
    assert.equal(sql("SELECT count(*) FROM dispatch_jobs WHERE order_id="+id),'0')
    assert.deepEqual(await inbox(r),[])
  }finally{sql('DROP TRIGGER qa_pause ON offers; DROP FUNCTION qa_pause_offer()')}
})

test('SIGKILL after dispatch COMMIT, before BullMQ acknowledgement, recovers the same job',async()=>{
  const {near,riders:[r],c,s}=await actors(58,1)
  await ping(r,near)
  docker('stop','-t','5','worker')
  try{
    const o=await ready(c,s)
    const id=uuid(o.id)
    const lease=sql(`INSERT INTO dispatch_jobs(order_id,lease_id,lease_until)
      VALUES(${id},gen_random_uuid(),clock_timestamp()+interval '15 seconds') RETURNING lease_id`)
    uuid(lease)
    const data={order_id:o.id,lease_id:lease,radius:5}
    // Run the real transaction processor in an isolated BullMQ worker process.
    const setup=`
      import {Worker,Queue} from 'bullmq'
      import {dispatch} from './dist/src/dispatch.js'
      import {redis} from './dist/src/geo.js'
      import {once} from 'node:events'
      import assert from 'node:assert/strict'
      if(redis.status!=='ready')await once(redis,'ready')
      const name='qa-${lease}'
      const options={connection:{url:process.env.REDIS_URL},lockDuration:2000,stalledInterval:1000}
      const queue=new Queue(name,options)
      setTimeout(()=>process.exit(8),14000).unref()
    `
    const run=code=>docker('exec','-T','api','node','--input-type=module','-e',setup+code)
    assert.throws(()=>run(`
      await queue.add('offer',${JSON.stringify(data)},{jobId:'commit-crash'})
      new Worker(name,async job=>{
        await dispatch(job.data)
        process.kill(process.pid,'SIGKILL')
      },options)
    `),e=>e.status===137)
    const first=await offer(r,o)
    const output=run(`
      assert.equal(await (await queue.getJob('commit-crash')).getState(),'active')
      const worker=new Worker(name,async job=>{
        assert.equal(job.id,'commit-crash')
        await dispatch(job.data)
      },options)
      const [job]=await once(worker,'completed')
      assert.equal(job.id,'commit-crash')
      assert.ok(job.attemptsStarted>=2)
      await worker.close()
      await queue.obliterate()
      await queue.close()
      console.log('Recovered stalled job')
      process.exit(0)
    `)
    assert.match(output,/Recovered stalled job/)
    assert.equal(sql('SELECT count(*) FROM offers WHERE order_id='+id),'1')
    assert.equal((await offer(r,o)).offer_id,first.offer_id)
    await api(claim(r,first),r,{})
    await status(o,admin,'CANCELLED')
  }finally{docker('start','worker')}
})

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
    const younger=await ready(c,s)
    const token=sql("INSERT INTO dispatch_jobs(order_id,due_at,lease_id,lease_until) VALUES ("+id+",'epoch',gen_random_uuid(),now()-interval '1 second') RETURNING lease_id")
    uuid(token)
    sql("INSERT INTO dispatch_jobs(order_id,due_at) VALUES ("+uuid(younger.id)+",'epoch')")
    const job=JSON.stringify({order_id:o.id,lease_id:token,radius:5})
    docker('exec','-T','api','node','--input-type=module','-e',`
      import {lease,dispatch} from './dist/src/dispatch.js'
      import {redis} from './dist/src/geo.js'
      import {once} from 'node:events'
      import assert from 'node:assert/strict'
      if(redis.status!=='ready')await once(redis,'ready')
      const original=${job}
      const ids=(await lease()).map(j=>j.order_id).filter(id=>[original.order_id,'${younger.id}'].includes(id))
      assert.deepEqual(ids,[original.order_id,'${younger.id}'])
      await dispatch(original)
      await dispatch(original)
      process.exit(0)
    `)
    assert.equal(sql('SELECT count(*) FROM offers WHERE order_id='+id),'1')
    await status(younger,admin,'CANCELLED')
    await status(o,admin,'CANCELLED')
  }finally{docker('start','worker')}
})

test('movement outside the issued radius withdraws a booking and releases its slot',async()=>{
  const {near,riders:[a,b],c,s}=await actors(61,2)
  const upper={...a,id:a.id.toUpperCase()}
  await ping(upper,near)
  await ping(b,{...near,lat:61.003})
  const o=await ready(c,s)
  const first=await offer(a,o)
  assert.deepEqual(await inbox(upper),[first])
  assert.equal(sql('SELECT radius_km FROM offers WHERE id='+uuid(first.offer_id)),'5')
  await ping(upper,{...near,lat:61.1})
  assert.deepEqual(await inbox(a),[])
  assert.equal((await request(claim(upper,first),a,{})).code,409)
  assert.equal(sql('SELECT state FROM offers WHERE id='+uuid(first.offer_id)),'CANCELLED')
  const second=await offer(b,o)
  const bCaps={...b,id:b.id.toUpperCase()}
  const accepted=await api(claim(bCaps,{offer_id:second.offer_id.toUpperCase()}),b,{})
  assert.equal(accepted.rider_id,b.id)
  await status(o,admin,'CANCELLED')
  // 6.7 km is within the surge maximum but outside a normal reservation.
  await ping(a,near)
  const next=await ready(c,s)
  const prev=await offer(a,next)
  await ping(a,{...near,lat:61.06})
  await offer(b,next)
  assert.equal((await request(claim(a,prev),a,{})).code,409)
  await status(next,admin,'CANCELLED')
})
