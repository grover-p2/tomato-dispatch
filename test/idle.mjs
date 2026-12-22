// Destructive Redis-loss drill for a new GitHub-hosted Compose project only.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {test} from 'node:test'
import {api,base,ping,inbox,ready,claim,status,sleep,place,sign,event} from '../scripts/client.mjs'

assert.equal(process.env.GITHUB_ACTIONS,'true')
assert.match(process.env.GITHUB_RUN_ID,/^[0-9]+$/)
assert.equal(process.env.COMPOSE_PROJECT_NAME,'tomato_ci_'+process.env.GITHUB_RUN_ID)
assert.equal(base,'http://127.0.0.1:3000')
const compose=(...args)=>execFileSync('docker',['compose',...args],{encoding:'utf8',timeout:30000}).trim()
const sql=q=>compose('exec','-T','postgres','psql','-U','tomato','-d','tomato','-qAt','-v','ON_ERROR_STOP=1','-c',q)
const cache=(...args)=>compose('exec','-T','redis','redis-cli',...args)
const uuid=id=>{assert.match(id,/^[a-f0-9-]{36}$/);return "'"+id+"'"}
async function until(fn,limit=8000){
  const start=Date.now()
  do{
    const value=await fn()
    if(value)return value
    await sleep(70)
  }while(Date.now()-start<limit)
  assert.fail('Expected condition in '+limit+'ms')
}
const offer=(r,o,ms)=>until(async()=>(await inbox(r)).find(x=>x.order_id===o.id),ms)
const near={lat:5,lng:75}
const seed=()=>api('/eval/actors',null,{near,riders:1,customers:1,restaurants:1,rider_capacity:1})

test('two idle relays bound SQL traffic and wake on committed READY',async()=>{
  assert.equal(sql('SELECT count(*) FROM dispatch_jobs'),'0')
  assert.equal(cache('PUBSUB','NUMSUB','tomato:dispatch:wake').split('\n').at(-1),'2')
  sql(`CREATE SEQUENCE qa_scans;
    CREATE FUNCTION count_scans() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM nextval('qa_scans'); RETURN NULL; END $$;
    CREATE TRIGGER scan_counter AFTER UPDATE ON order_outbox
      FOR EACH STATEMENT EXECUTE FUNCTION count_scans()`)
  try{
    await sleep(9100)
    const scans=Number(sql('SELECT last_value FROM qa_scans'))
    console.log('IDLE_SCANS',scans,'in 9.1 seconds across two workers')
    assert.ok(scans>=4&&scans<=6)
  }finally{sql('DROP TRIGGER scan_counter ON order_outbox; DROP FUNCTION count_scans(); DROP SEQUENCE qa_scans')}
  const {riders:[r],customers:[c],restaurants:[s]}=await seed()
  await ping(r,near)
  const start=Date.now()
  const o=await ready(c,s)
  const first=await offer(r,o,2200)
  console.log('READY_WAKE_MS including placement and payment',Date.now()-start)
  await api(claim(r,first),r,{})
  await status(o,r,'PICKED_UP')
  const waiting=await ready(c,s)
  // Make a normal timer retry impossible during the assertion window.
  await until(()=>sql(`UPDATE dispatch_jobs SET due_at=now()+interval '1 minute'
    WHERE order_id=${uuid(waiting.id)} AND lease_id IS NULL AND last_full_at IS NOT NULL
    RETURNING 1`)==='1')
  const release=Date.now()
  await status(o,r,'DELIVERED')
  const next=await offer(r,waiting,2200)
  console.log('SLOT_WAKE_MS',Date.now()-release)
  await api(claim(r,next),r,{})
  await status(waiting,r,'PICKED_UP')
  await status(waiting,r,'DELIVERED')
  await ping(r,{...near,lat:6})
})

test('lost READY publication and lost Redis data preserve SQL assignment and retry',async()=>{
  const {riders:[r],customers:[c],restaurants:[s]}=await seed()
  await ping(r,near)
  const o=await place(c,s)
  const raw=event(o)
  await api('/payments/webhook',null,raw,sign(raw))
  await status(o,s,'ACCEPTED')
  await sleep(400)
  // Committed outbox, no API publication.
  const start=Date.now()
  sql("UPDATE orders SET status='READY' WHERE id="+uuid(o.id))
  const first=await offer(r,o,6500)
  console.log('LOST_HINT_RECOVERY_MS',Date.now()-start)
  await api(claim(r,first),r,{})
  const waiting=await ready(c,s)
  await until(()=>sql('SELECT last_full_at IS NOT NULL FROM dispatch_jobs WHERE order_id='+uuid(waiting.id))==='t')
  compose('stop','-t','5','worker')
  try{
    const token=sql(`UPDATE dispatch_jobs SET lease_id=gen_random_uuid(),due_at=now(),
      lease_until=now()+interval '3 seconds' WHERE order_id=${uuid(waiting.id)} RETURNING lease_id`)
    uuid(token)
    const data=JSON.stringify({order_id:waiting.id,lease_id:token,radius:5})
    compose('exec','-T','api','node','--input-type=module','-e',`
      import {Queue} from 'bullmq'
      const q=new Queue('dispatch',{connection:{url:process.env.REDIS_URL}})
      await q.add('offer',${data})
      await q.close()`)
    assert.ok(Number(cache('LLEN','bull:dispatch:wait'))>=1)
    assert.equal(cache('FLUSHDB','SYNC'),'OK')
    assert.equal(cache('EXISTS','fix:'+r.id,'bull:dispatch:wait'),'0')
    const held=await api('/orders/'+o.id,c)
    assert.equal(held.rider_id,r.id)
    assert.equal(held.location,null)
    assert.equal(held.eta_seconds,null)
    await status(o,r,'PICKED_UP')
    await status(o,r,'DELIVERED')
    await ping(r,near)
  }finally{compose('start','worker')}
  const next=await offer(r,waiting,12000)
  await api(claim(r,next),r,{})
  assert.equal(sql('SELECT count(*) FROM offers WHERE order_id='+uuid(waiting.id)),'1')
  await status(waiting,r,'PICKED_UP')
  await status(waiting,r,'DELIVERED')
  await until(async()=>(await fetch(base+'/ready')).ok)
})
