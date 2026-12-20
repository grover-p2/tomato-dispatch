import http from 'node:http'
import https from 'node:https'
import {createHmac,randomUUID,randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'

export const sleep=ms=>new Promise(r=>setTimeout(r,ms))
export const near={lat:28.61,lng:77.21}
let socketPath
const base=new URL(process.env.BASE_URL||'http://127.0.0.1:3000')
const transport=base.protocol==='https:'?https:http
export async function isolated(){
  transport.globalAgent.maxSockets=6
  const tmp=mkdtempSync(join(tmpdir(),'tomato-'))
  socketPath=process.platform==='win32'?'\\\\.\\pipe\\tomato-'+randomUUID():join(tmp,'app.sock')
  Object.assign(process.env,{JWT_SECRET:randomBytes(32).toString('hex'),WEBHOOK_SECRET:'whsec_aiopen_r2_test',
    DB_PATH:join(tmp,'test.db'),ENABLE_EVAL:'true',RADIUS_KM:'5'})
  const {start}=await import('./server.js')
  const {db}=await import('./store.js')
  const server=start(socketPath)
  await once(server,'listening')
  return async()=>{
    server.closeAllConnections()
    server.close()
    await once(server,'close')
    db.close()
    for(let i=0;i<10;i++){
      await sleep(50)
      try{rmSync(tmp,{recursive:true,force:true});return}catch(e){if(i===9) throw e}
    }
  }
}
export function request(path,user,body,headers={},stream=false,retries=10){
  const raw=body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body)
  return new Promise((resolve,reject)=>{
    const req=transport.request(new URL('/api'+path,base),{socketPath,method:raw===undefined?'GET':'POST',
      headers:{'Content-Type':'application/json',...(user?{Authorization:'Bearer '+user.token}:{}),...headers}},
    res=>{
      if(stream) return resolve(res)
      let data=''
      res.on('data',c=>data+=c)
      res.on('end',()=>{
        try{resolve({code:res.statusCode,data:JSON.parse(data)})}catch(e){reject(e)}
      })
      res.on('error',reject)
    })
    req.on('error',e=>{if(socketPath && e.code==='ENOENT' && retries) setTimeout(()=>resolve(request(path,user,body,headers,stream,retries-1)),15); else reject(e)})
    req.setTimeout(15000,()=>req.destroy(new Error('Request timed out')))
    req.end(raw)
  })
}
export async function api(...args){
  const {code,data}=await request(...args)
  if(code>=300) throw new Error(args[0]+' '+code+' '+JSON.stringify(data))
  return data
}
export function sign(raw,t=Math.floor(Date.now()/1000)){
  const sig=createHmac('sha256',process.env.WEBHOOK_SECRET||'whsec_aiopen_r2_test').update(t+'.'+raw).digest('hex')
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


