import type {FastifyReply} from 'fastify'
import {getOrder,pool} from './db.js'
import {Redis} from 'ioredis'
import {fix,redisUrl,localUpdates,topic} from './geo.js'
import {ensure,distance,plan,shop,travel,type Order,type User} from './domain.js'

export async function route(id:string){
  const p=await fix(id)
  if(!p||Date.now()-Math.min(p.at,p.observed_at)>=60000)return {location:null,stops:[],distance_km:null}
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
  return {...info,delivery_location:{lat,lng},location:drop?trip?.location??null:null,
    eta_seconds:active?(o.rider_id?drop?.eta_seconds??null:o.paid&&o.status!=='READY'?estimate:null):o.status==='DELIVERED'?0:null}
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
const subscriber=new Redis(redisUrl,{lazyConnect:true,connectionName:'tomato-tracking',autoResubscribe:true})
subscriber.on('error',e=>console.error('SSE subscriber',e.message))
function invalidate(key:string){
  for(const client of channels.get(key)??[])client.refresh()
}
export async function listen(){
  subscriber.on('pmessage',(_pattern,channel,key)=>{
    if(channel===topic)invalidate(key)
  })
  await subscriber.connect()
  const subscriptions=await subscriber.psubscribe(topic)
  console.log('Tracking subscription',topic,subscriptions)
  localUpdates.on('update',invalidate)
}
export const trackingReady=()=>subscriber.status==='ready'
export function shutdown(){
  for(const client of clients)client.close()
  localUpdates.off('update',invalidate)
  subscriber.disconnect()
}
function owns(o:Order,u:User){
  ensure(u.role==='CUSTOMER'&&o.customer_id===u.sub,403,'Order access denied')
}

// Project explicitly. Neither another stop on the same route nor a future
// column added to the details view should become part of a tracking frame.
async function frame(o:Order){
  const {id,status,total,paid,rider_id,location,eta_seconds}=await snapshot(o)
  const terminal=status==='CANCELLED'||status==='DELIVERED'
  const validUntil=location?Math.min(location.at,location.observed_at)+60000:0
  const live=location&&validUntil>Date.now()
  const presence=terminal?'ended':!rider_id?'unassigned':live?'live':'unavailable'
  const data={id,status,total,paid,rider_id,location:live?location:null,
    location_status:presence,eta_seconds:presence==='unavailable'?null:eta_seconds,
    eta_source:terminal||eta_seconds===null||presence==='unavailable'?null:'distance_estimate'}
  return {json:JSON.stringify(data),validUntil:live?validUntil:0,terminal}
}

export async function track(reply:FastifyReply,id:string,u:User){
  const initial=await getOrder(id)
  owns(initial,u)
  const out=reply.raw
  if(out.destroyed||out.writableEnded)return
  reply.hijack()
  let closed=false,busy=false,dirty=false,last='',heartbeat=Date.now()
  let stale:NodeJS.Timeout|undefined
  const deadline=u.exp*1000
  function close(){
    if(closed)return
    closed=true
    clients.delete(client)
    leave('o:'+id,client)
    if(client.rider)leave('r:'+client.rider,client)
    clearInterval(timer)
    clearTimeout(expiry)
    clearTimeout(stale)
    if(!out.destroyed&&!out.writableEnded)out.end()
  }
  function write(chunk:string){
    if(closed||out.destroyed||out.writableEnded||Date.now()>=deadline){close();return}
    // A slow consumer reconnects for current state instead of accumulating a queue.
    if(out.writableLength+Buffer.byteLength(chunk)>65536){out.destroy();close();return}
    out.write(chunk)
    heartbeat=Date.now()
  }
  async function refresh(){
    if(closed)return
    if(busy){dirty=true;return}
    busy=true
    try{
      do{
        dirty=false
        const o=await getOrder(id)
        if(closed)return
        owns(o,u)
        if(client.rider!==o.rider_id){
          if(client.rider)leave('r:'+client.rider,client)
          client.rider=o.rider_id
          if(client.rider)join('r:'+client.rider,client)
        }
        const state=await frame(o)
        if(closed)return
        clearTimeout(stale)
        if(state.validUntil)stale=setTimeout(refresh,Math.max(1,state.validUntil-Date.now()))
        if(last!==state.json){
          write('data: '+state.json+'\n\n')
          last=state.json
        }
        if(state.terminal){close();return}
      }while(dirty&&!closed)
    }catch{close()}finally{busy=false}
  }
  const client:Listener={id,rider:initial.rider_id,refresh,close}
  clients.add(client)
  join('o:'+id,client)
  if(client.rider)join('r:'+client.rider,client)
  // Subscribe before rereading to close the authorization-to-subscription gap.
  const timer=setInterval(()=>{
    if(Date.now()-heartbeat>=15000)write(': heartbeat\n\n')
    void refresh()
  },5000)
  const expiry=setTimeout(close,Math.max(0,deadline-Date.now()))
  out.once('close',close)
  out.once('error',close)
  out.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'private, no-store, no-transform',
    'X-Accel-Buffering':'no','Connection':'keep-alive'})
  write('retry: 3000\n\n')
  await refresh()
}
