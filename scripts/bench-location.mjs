// Run against a disposable evaluation stack. Each actor sends one ping per five seconds.
import http from 'node:http'
import https from 'node:https'
import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'
import {api,base,sleep} from './client.mjs'

const count=Number(process.argv[2]??5000)
const rounds=Number(process.argv[3]??4)
assert.ok(Number.isInteger(count)&&count>0&&count<=10000)
assert.ok(Number.isInteger(rounds)&&rounds>=2&&rounds<=10)
const transport=new URL(base).protocol==='https:'?https:http
const agent=new transport.Agent({keepAlive:true,maxSockets:96})
const near={lat:12.97,lng:77.59}
const riders=[]
while(riders.length<count){
  const n=Math.min(1000,count-riders.length)
  const data=await api('/eval/actors',null,{near,riders:n,customers:0,restaurants:0,rider_capacity:2})
  assert.equal(data.riders.length,n)
  riders.push(...data.riders)
}
const urls=riders.map(r=>new URL('/api/riders/'+r.id+'/location',base))
function send(i,round){
  const body=JSON.stringify({lat:near.lat+0.05*Math.sin(i+round/20),
    lng:near.lng+0.05*Math.cos(3*i+round/20),timestamp:Date.now()})
  return new Promise((resolve,reject)=>{
    const req=transport.request(urls[i],{agent,method:'POST',headers:{
      authorization:'Bearer '+riders[i].token,'content-type':'application/json',
      'content-length':Buffer.byteLength(body)}},res=>{
      let text=''
      res.on('data',chunk=>text+=chunk)
      res.on('error',reject)
      res.on('end',()=>{
        try{
          if(res.statusCode!==200||JSON.parse(text).applied!==true)
            throw Error('Unexpected location response '+res.statusCode)
          resolve()
        }catch(e){reject(e)}
      })
    })
    req.setTimeout(10000,()=>req.destroy(Error('HTTP timeout')))
    req.on('error',reject)
    req.end(body)
  })
}
function stats(samples){
  samples.sort((a,b)=>a-b)
  const q=p=>Number(samples[Math.ceil(samples.length*p)-1].toFixed(2))
  return {p50:q(0.5),p95:q(0.95),p99:q(0.99),max:q(1)}
}
async function run(label,waves,offset,burst=false){
  const latencies=[],endToEnd=[]
  let errors=0,cursor=0
  const total=count*waves
  const start=performance.now()
  async function producer(){
    for(;;){
      const index=cursor++
      if(index>=total)return
      const due=start+(burst?0:index*5000/count)
      const wait=due-performance.now()
      if(wait>0)await sleep(Math.ceil(wait))
      const begin=performance.now()
      try{
        await send(index%count,offset+Math.floor(index/count))
      }catch(e){
        if(errors++===0)console.error(e.message)
      }
      const end=performance.now()
      latencies.push(end-begin)
      endToEnd.push(end-due)
    }
  }
  await Promise.all(Array.from({length:96},()=>producer()))
  const elapsed=performance.now()-start
  console.log('LOCATION_BENCH '+JSON.stringify({label,riders:count,requests:total,errors,
    targetPerSec:burst?null:count/5,successfulPerSec:Math.round((total-errors)*1000/elapsed),
    elapsedMs:Math.round(elapsed),httpMs:stats(latencies),scheduledToAckMs:stats(endToEnd)}))
  assert.equal(errors,0)
}
try{
  await run('cold',1,0)
  await run('steady',rounds-1,1)
  await sleep(5000)
  await run('burst',1,rounds,true)
}finally{agent.destroy()}

