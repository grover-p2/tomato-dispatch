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
for(const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{running=false})
let cleaned=0
while(running){
  try{
    if(Date.now()-cleaned>=1000){
      await cleanup()
      if(worker.isRunning()&&!worker.isPaused())await redis.set('worker:alive','1','EX',15)
      cleaned=Date.now()
    }
    await relayReady()
    const jobs=await lease()
    if(jobs.length){
      const ranked=await regionalJobs(jobs)
      await queue.addBulk(ranked.map(job=>({name:'offer',data:job,
        opts:{jobId:job.lease_id,removeOnComplete:true,removeOnFail:500,attempts:3,backoff:{type:'exponential',delay:250}}})))
    }
    await sleep(jobs.length===64?10:100)
  }catch(e){console.error('Relay failed',e);await sleep(500)}
}
await worker.close()
await queue.close()
await redis.quit()
await pool.end()

