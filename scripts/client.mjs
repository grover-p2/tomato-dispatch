import {existsSync} from 'node:fs'
if(existsSync('.env'))process.loadEnvFile('.env')
import {createHmac,randomUUID} from 'node:crypto'
export const base=process.env.BASE_URL||'http://127.0.0.1:3000'
export const near={lat:28.61,lng:77.21}
export const sleep=ms=>new Promise(r=>setTimeout(r,ms))
export const metrics={requests:0,errors:0}
export async function request(...args){
  metrics.requests++
  try{
    const result=await send(...args)
    if((result.code??result.status)>=400)metrics.errors++
    return result
  }catch(e){metrics.errors++;throw e}
}
async function send(path,user,body,headers={},stream=false){
  const raw=typeof body==='string'?body:JSON.stringify(body)
  const res=await fetch(base+'/api'+path,{method:body===undefined?'GET':'POST',
    headers:{...(raw?{'Content-Type':'application/json'}:{}),...(user?{Authorization:'Bearer '+user.token}:{}),...headers},
    body:raw,signal:AbortSignal.timeout(stream?60000:15000)})
  if(stream)return res
  return {code:res.status,data:await res.json()}
}
export async function api(...args){
  const {code,data}=await request(...args)
  if(code>=300)throw Error(args[0]+' '+code+' '+JSON.stringify(data))
  return data
}
export function sign(raw,t=Math.floor(Date.now()/1000)){
  const sig=createHmac('sha256',process.env.WEBHOOK_SECRET).update(t+'.'+raw).digest('hex')
  return {'X-Signature':'t='+t+',v1='+sig}
}
export const ping=(r,p=near)=>api('/riders/'+r.id+'/location',r,p)
export const inbox=async r=>(await api('/riders/'+r.id+'/offers',r)).offers
export const claim=(r,o)=>'/riders/'+r.id+'/offers/'+o.offer_id+'/accept'
export const status=(o,u,status)=>api('/orders/'+o.id+'/status',u,{status})
export const place=(c,s,key=randomUUID(),total=100)=>api('/orders',c,
  {restaurant_id:s.id,total,delivery_location:{lat:28.63,lng:77.24}},{'Idempotency-Key':key})
export const event=o=>JSON.stringify({id:randomUUID(),type:'payment.succeeded',data:{order_id:o.id,amount:o.total}})
export async function ready(c,s,o,paid=false){
  o??=await place(c,s)
  const raw=event(o)
  if(!paid) await api('/payments/webhook',null,raw,sign(raw))
  await status(o,s,'ACCEPTED')
  return status(o,s,'READY')
}
