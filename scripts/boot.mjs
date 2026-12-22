import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {readdirSync,readFileSync} from 'node:fs'
import pg from 'pg'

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
const {DATABASE_URL,PATH,HOME,NODE_ENV}=process.env
// A sleeping evaluation instance starts the same image repeatedly. Skip
// launching the CLI only on an exact match with the completed migration set.
async function currentSchema(){
  const db=new pg.Client({connectionString:DATABASE_URL,connectionTimeoutMillis:3000,
    statement_timeout:3000})
  db.on('error',()=>console.warn('Startup schema probe disconnected'))
  try{
    const root='prisma/migrations'
    const files=readdirSync(root,{withFileTypes:true}).filter(d=>d.isDirectory())
    if(!files.length)return false
    await db.connect()
    const {rows}=await db.query('SELECT migration_name,checksum,finished_at,rolled_back_at FROM "_prisma_migrations"')
    if(rows.length!==files.length)return false
    return files.every(({name})=>{
      const applied=rows.find(r=>r.migration_name===name)
      return applied?.finished_at&&!applied.rolled_back_at&&
        applied.checksum===createHash('sha256').update(readFileSync(root+'/'+name+'/migration.sql')).digest('hex')
    })
  }catch{return false}
  finally{await db.end().catch(()=>{})}
}
const started=Date.now()
const current=await currentSchema()
if(!stopping&&!current){
  const migration=start(['node_modules/prisma/build/index.js','migrate','deploy'],{DATABASE_URL,PATH,HOME,NODE_ENV})
  const [code]=await once(migration,'exit')
  if(!stopping&&code!==0)throw Error('Migration failed. Startup aborted.')
}
if(!stopping){
  console.log('Schema startup',current?'verified':'migrated',Date.now()-started,'ms')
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
