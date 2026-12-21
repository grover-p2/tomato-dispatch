import {spawn} from 'node:child_process'
import {once} from 'node:events'

for(const name of ['DATABASE_URL','REDIS_URL','JWT_SECRET','WEBHOOK_SECRET']){
  if(!process.env[name])throw Error('Missing '+name)
}
const children=new Set()
let stopping=false
function stop(code){
  if(stopping)return
  stopping=true
  process.exitCode=code
  for(const child of children)child.kill('SIGTERM')
  setTimeout(()=>{for(const child of children)child.kill('SIGKILL')},28000).unref()
}
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>stop(0))
function start(args,env,service=false){
  const child=spawn(process.execPath,args,{stdio:'inherit',env})
  children.add(child)
  child.once('error',()=>{children.delete(child);stop(1)})
  child.once('exit',()=>{
    children.delete(child)
    if(service&&!stopping)stop(1)
  })
  return child
}
const source=process.env.DATABASE_URL
if(process.env.CUTOVER_URL)process.env.DATABASE_URL=process.env.CUTOVER_URL
const {DATABASE_URL,PATH,HOME,NODE_ENV}=process.env
const migration=start(['node_modules/prisma/build/index.js','migrate','deploy'],{DATABASE_URL,PATH,HOME,NODE_ENV})
const [code]=await once(migration,'exit')
if(!stopping){
  if(code!==0)throw Error('Migration failed. Startup aborted.')
  if(process.env.CUTOVER_URL){await transfer(source,DATABASE_URL);delete process.env.CUTOVER_URL}
  const worker={...process.env}
  for(const key of ['JWT_SECRET','WEBHOOK_SECRET','OPENAI_API_KEY'])delete worker[key]
  start(['dist/src/worker.js'],worker,true)
  start(['dist/src/api.js'],process.env,true)
  const {RENDER_EXTERNAL_URL,RENDER_GIT_COMMIT,WEBHOOK_SECRET}=process.env
  if(process.env.PUBLIC_SMOKE_ON_DEPLOY==='true'&&RENDER_EXTERNAL_URL&&RENDER_GIT_COMMIT){
    // Keep test failures separate from service lifecycle. Avoid seeding on every wake.
    const {Redis}=await import('ioredis')
    const cache=new Redis(process.env.REDIS_URL,{maxRetriesPerRequest:1,commandTimeout:4000})
    cache.on('error',()=>console.error('Smoke coordination unavailable'))
    try{
      const acquired=await cache.set('smoke:'+RENDER_GIT_COMMIT,'1','EX',604800,'NX')
      if(acquired&&!stopping)start(['scripts/smoke-public.mjs'],{RENDER_EXTERNAL_URL,WEBHOOK_SECRET})
    }catch{console.error('PUBLIC_SMOKE skipped due to coordination failure')}
    finally{cache.disconnect()}
  }
}

// Short-lived deployment step. No credentials or row data are logged.
async function transfer(source,target){
  const {default:pg}=await import('pg')
  const open=url=>new pg.Client({connectionString:url,connectionTimeoutMillis:12000})
  const a=open(source),b=open(target)
  const tables=['actors','rider_slots','orders','payments','offers','dispatch_jobs','order_outbox','order_history']
  try{
    await b.connect()
    await b.query("BEGIN; SET LOCAL TIME ZONE 'UTC'; SET LOCAL lock_timeout='10s'")
    await b.query("SELECT pg_advisory_xact_lock(298721)")
    await b.query('CREATE SCHEMA IF NOT EXISTS cutover; CREATE TABLE IF NOT EXISTS cutover.verified (name text PRIMARY KEY, records bigint NOT NULL)')
    if((await b.query("SELECT 1 FROM cutover.verified WHERE name='complete'")).rowCount){
      await b.query('ROLLBACK')
      return
    }
    await a.connect()
    await a.query("BEGIN; SET LOCAL TIME ZONE 'UTC'; SET LOCAL lock_timeout='6s'")
    await a.query('LOCK TABLE '+tables.join(',')+' IN SHARE ROW EXCLUSIVE MODE')
    await b.query('LOCK TABLE '+tables.join(',')+' IN ACCESS EXCLUSIVE MODE')
    let total=0
    for(const t of tables){
      if((await b.query('SELECT 1 FROM '+t+' LIMIT 1')).rowCount)throw Error('Nonempty destination')
      const snapshot="SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)), '[]')::text AS payload, count(*)::int AS n FROM "+t+" r"
      const {payload,n}=(await a.query(snapshot)).rows[0]
      await b.query('ALTER TABLE '+t+' DISABLE TRIGGER USER')
      await b.query('INSERT INTO '+t+' SELECT * FROM jsonb_populate_recordset(NULL::'+t+',$1::jsonb)',[payload])
      await b.query('ALTER TABLE '+t+' ENABLE TRIGGER USER')
      if((await b.query(snapshot)).rows[0].payload!==payload)throw Error('Mismatch')
      await b.query('INSERT INTO cutover.verified VALUES ($1,$2)',[t,n])
      total+=n
    }
    // Fence old writers during the rolling deploy. Automatically expire the fence.
    await a.query(`CREATE OR REPLACE FUNCTION fence_cutover() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF clock_timestamp()<TG_ARGV[0]::timestamptz THEN RAISE EXCEPTION 'Cutover in progress'; END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END $$`)
    const until=(await a.query("SELECT quote_literal(clock_timestamp()+interval '12 minutes') AS ts")).rows[0].ts
    for(const t of tables)await a.query('CREATE OR REPLACE TRIGGER cutover_guard BEFORE INSERT OR UPDATE OR DELETE ON '+t+' FOR EACH ROW EXECUTE FUNCTION fence_cutover('+until+')')
    await b.query("INSERT INTO cutover.verified VALUES ('complete',$1)",[total])
    await a.query('COMMIT')
    await b.query('COMMIT')
    console.log('CUTOVER verified records',total)
  }catch(e){
    console.error('CUTOVER aborted',String(e.code||'validation').slice(0,12))
    throw Error('Database transfer aborted')
  }finally{await Promise.allSettled([a.end(),b.end()])}
}
