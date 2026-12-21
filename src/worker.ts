import {createServer} from 'node:http'
import {relayReady} from './outbox.js'
import {Queue,Worker} from 'bullmq'
import {setTimeout as sleep} from 'node:timers/promises'
import {dispatch,lease,exhausted,type DispatchJob} from './dispatch.js'
import {cleanup,redis,redisUrl} from './geo.js'
import {pool} from './db.js'
import {regionalJobs} from './surge.js'

const opts={connection:{url:redisUrl,maxRetriesPerRequest:null}}
const queue=new Queue('dispatch',opts)
const worker=new Worker<DispatchJob>('dispatch',async job=>dispatch(job.data),
  {...opts,concurrency:10})
worker.on('failed',(job,e)=>{
  console.error('Dispatch failure',job?.id,e.message)
  if(job&&job.attemptsMade>=(job.opts.attempts??1))
    void exhausted(job.data).catch(err=>console.error('Retry deferred to lease expiry',err.message))
})
worker.on('error',e=>console.error('Worker',e.message))
queue.on('error',e=>console.error('Queue',e.message))
await Promise.all([worker.waitUntilReady(),queue.waitUntilReady()])
let running=true
let lastSuccess=0
const probe=createServer((req,res)=>{
  const ok=running&&worker.isRunning()&&!worker.isPaused()&&Date.now()-lastSuccess<15000
  res.writeHead(req.url==='/ready'?(ok?200:503):404).end()
})
probe.listen(9091,'127.0.0.1')
function stop(){
  if(!running)return
  running=false
  probe.close()
  setTimeout(()=>process.exit(1),25000).unref()
  void worker.pause(true).catch(()=>console.error('Worker pause failed'))
}
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,stop)
let cleaned=0
let lastWork=Date.now()
while(running){
  try{
    await relayReady()
    const jobs=await lease()
    if(jobs.length){
      lastWork=Date.now()
      const ranked=await regionalJobs(jobs)
      await queue.addBulk(ranked.map(job=>({name:'offer',data:job,
        opts:{jobId:job.lease_id,removeOnComplete:true,removeOnFail:500,attempts:3,backoff:{type:'exponential',delay:250}}})))
    }
    if(running&&Date.now()-cleaned>=1000){
      await cleanup()
      if(worker.isRunning()&&!worker.isPaused())await redis.set('worker:alive','1','EX',15)
      cleaned=Date.now()
    }
    lastSuccess=Date.now()
    // Limit cross-provider database traffic when the fleet has been idle.
    const interval=Date.now()-lastWork>30000?1000:100
    await sleep(jobs.length===64?10:interval)
  }catch(e){console.error('Relay failed',e);await sleep(500)}
}
await worker.close()
await queue.close()
await redis.quit()
await pool.end()

