import type {FastifyReply} from 'fastify'
import {getOrder,pool} from './db.js'
import {Redis} from 'ioredis'
import {fix,redisUrl,localUpdates,topic} from './geo.js'
import {authorize,distance,plan,shop,travel,type Order,type User} from './domain.js'

export async function route(id:string){
  const p=await fix(id)
  if(!p)return {location:null,stops:[],distance_km:null}
  const {rows}=await pool.query<Order>(`SELECT * FROM details
    WHERE rider_id=$1 AND status IN ('READY','PICKED_UP') ORDER BY id`,[id])
  return {location:p,...plan(p,rows)}
}
export async function snapshot(o:Order){
  const {shop_lat,shop_lng,lat,lng,...info}=o
  const active=!['DELIVERED','CANCELLED'].includes(o.status)
  const trip=active&&o.rider_id?await route(o.rider_id).catch(()=>null):null
  const estimate=travel(distance(shop(o),o))+120+(o.status==='PLACED'?720:o.status==='ACCEPTED'?480:0)
  const drop=trip?.stops.find(s=>s.order_id===o.id&&s.action==='DROPOFF')
  return {...info,delivery_location:{lat,lng},location:trip?.location??null,
    eta_seconds:active?(o.rider_id?drop?.eta_seconds??null:estimate):o.status==='DELIVERED'?0:null}
}
export type Snapshot=Awaited<ReturnType<typeof snapshot>>
type Listener={id:string,rider:string|null,refresh:()=>void,close:()=>void}
const clients=new Set<Listener>()
const channels=new Map<string,Set<Listener>>()
function join(key:string,client:Listener){
  const listeners=channels.get(key)??new Set<Listener>()
  listeners.add(client)
  channels.set(key,listeners)
}
function leave(key:string,client:Listener){
  const listeners=channels.get(key)
  listeners?.delete(client)
  if(!listeners?.size)channels.delete(key)
}
const subscriber=new Redis(redisUrl)
subscriber.on('error',e=>console.error('SSE subscriber',e.message))
function invalidate(key:string){
  for(const client of channels.get(key)??[])client.refresh()
}
export async function listen(){
  await subscriber.subscribe(topic)
  localUpdates.on('update',invalidate)
  subscriber.on('message',(_,key)=>invalidate(key))
}
export function shutdown(){
  for(const client of clients)client.close()
  localUpdates.off('update',invalidate)
  subscriber.disconnect()
}
export async function track(reply:FastifyReply,id:string,u:User){
  const initial=await getOrder(id)
  authorize(initial,u,true)
  reply.hijack()
  const out=reply.raw
  out.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store, no-transform',
    'X-Accel-Buffering':'no','Connection':'keep-alive'})
  let busy=false,dirty=false,last='',heartbeat=0
  const close=()=>{if(!out.writableEnded)out.end()}
  const refresh=async()=>{
    if(busy){dirty=true;return}
    busy=true
    try{
      do{
        dirty=false
        const o=await getOrder(id)
        if(out.destroyed||out.writableEnded)return
        if(client.rider!==o.rider_id){
          if(client.rider)leave('r:'+client.rider,client)
          client.rider=o.rider_id
          if(client.rider)join('r:'+client.rider,client)
        }
        const json=JSON.stringify(await snapshot(o))
        if(out.destroyed||out.writableEnded)return
        if(out.writableLength>65536){out.destroy();return}
        if(last!==json){
          out.write('data: '+json+'\n\n')
          last=json
          heartbeat=Date.now()
        }else if(Date.now()-heartbeat>=15000){
          out.write(': heartbeat\n\n')
          heartbeat=Date.now()
        }
        if(['CANCELLED','DELIVERED'].includes(o.status)){close();return}
      }while(dirty)
    }catch{close()}finally{busy=false}
  }
  const client={id,rider:initial.rider_id,refresh,close}
  clients.add(client)
  join('o:'+id,client)
  if(client.rider)join('r:'+client.rider,client)
  const timer=setInterval(refresh,5000)
  const expiry=setTimeout(close,Math.max(0,u.exp*1000-Date.now()))
  out.once('close',()=>{
    clients.delete(client)
    leave('o:'+id,client)
    if(client.rider)leave('r:'+client.rider,client)
    clearInterval(timer)
    clearTimeout(expiry)
  })
  await refresh()
}
