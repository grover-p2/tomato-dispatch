import {createServer} from 'node:http'
import {channel,RelayWake} from './signals.js'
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
const wake=new RelayWake()
const hints=redis.duplicate({connectionName:'tomato-relay',enableOfflineQueue:true})
hints.on('error',()=>console.warn('Dispatch subscription unavailable, using SQL fallback'))
hints.on('message',(_,reason)=>wake.pulse(reason==='capacity'))
// On reconnect, reconcile even if no notification survived the disconnect.
hints.on('ready',()=>wake.pulse())
await Promise.all([worker.waitUntilReady(),queue.waitUntilReady(),
  hints.subscribe(channel)])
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
  wake.pulse()
  probe.close()
  setTimeout(()=>process.exit(1),25000).unref()
  void worker.pause(true).catch(()=>console.error('Worker pause failed'))
}
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,stop)
let cleaned=0
while(running){
  try{
    const scanStarted=Date.now()
    const capacity=wake.take()
    const {due,active}=await relayReady()
    const jobs=due||(capacity&&active)?await lease(capacity):[]
    if(jobs.length){
      const ranked=await regionalJobs(jobs)
      await queue.addBulk(ranked.map(job=>({name:'offer',data:job,
        opts:{removeOnComplete:true,removeOnFail:500,attempts:3,backoff:{type:'exponential',delay:250}}})))
    }
    if(running&&Date.now()-cleaned>=1000){
      await cleanup()
      if(worker.isRunning()&&!worker.isPaused())await redis.set('worker:alive','1','EX',15)
      cleaned=Date.now()
    }
    lastSuccess=Date.now()
    // Coalesce bursts. Bound recovery after a crash between COMMIT and publish.
    // Even a silent fleet receives regular database and heartbeat checks.
    if(!running)break
    if(jobs.length===64)await sleep(10)
    else if(active||due){
      // Cap hot-path scans at 20/s per relay. Accumulate signals during
      // the first 50 ms without delaying the first wake of an idle worker.
      const remaining=50-(Date.now()-scanStarted)
      if(remaining>0)await sleep(remaining)
      if(running)await wake.wait(Math.max(0,100-(Date.now()-scanStarted)))
    }else await wake.wait(4000)
  }catch(e){console.error('Relay failed',e);await sleep(500)}
}
hints.disconnect()
await worker.close()
await queue.close()
await redis.quit()
await pool.end()

