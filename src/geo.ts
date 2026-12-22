import {features} from './features.js'
import {EventEmitter} from 'node:events'
import {Redis} from 'ioredis'
import {env} from './db.js'
import {distance,ensure,type Point} from './domain.js'

export const redisUrl=env('REDIS_URL')
export const redis=new Redis(redisUrl,{
  maxRetriesPerRequest:1,enableOfflineQueue:false,commandTimeout:2000,enableAutoPipelining:true
})
redis.on('error',e=>console.error('Redis connection',e.message))
export const localUpdates=new EventEmitter()
export const topic='tomato:updates'
export type Fix=Point & {at:number,observed_at:number}
export type LocationInput={lat:number,lng?:number,lon?:number,timestamp?:number|string}

// A timestamp controls observation order. Only the Redis clock controls presence.
// Ignored samples never move the point, extend the TTL or wake SSE listeners.
const write=`
local time=redis.call('TIME')
local now=time[1]*1000+math.floor(time[2]/1000)
local supplied=tonumber(ARGV[5])
local observed=supplied or now
local previous=tonumber(redis.call('GET',KEYS[4]))
if observed>now+5000 then return {-1,now} end
if observed<=now-60000 or (supplied and previous and observed<=previous) then
  return {0,now}
end
-- A buffered sample has only the remainder of its freshness interval.
local freshAt=math.min(now,observed)
local point=cjson.encode({lat=tonumber(ARGV[2]),lng=tonumber(ARGV[3]),at=now,observed_at=observed})
redis.call('GEOADD',KEYS[1],ARGV[3],ARGV[2],ARGV[1])
redis.call('ZADD',KEYS[2],freshAt,ARGV[1])
redis.call('SET',KEYS[3],point,'PX',60000-(now-freshAt))
redis.call('SET',KEYS[5],now,'EX',86400)
redis.call('SET',KEYS[4],math.max(previous or 0,observed),'PX',120000)
redis.call('PUBLISH',ARGV[4],'r:'..ARGV[1])
return {1,now}`
redis.defineCommand('recordPosition',{numberOfKeys:5,lua:write})
const commands=redis as Redis & {
  recordPosition:(...args:(string|number)[])=>Promise<[number,number]>
}
function observedAt(value:LocationInput['timestamp']){
  if(value===undefined)return ''
  const ms=typeof value==='string'?Date.parse(value):value<1e11?value*1000:value
  ensure(Number.isSafeInteger(ms)&&ms>0,400,'Invalid timestamp')
  return ms
}
export async function ping(id:string,p:LocationInput){
  const lng=p.lng??p.lon
  ensure(lng!==undefined,400,'Longitude required')
  const [outcome,now]=await commands.recordPosition('fleet','seen','fix:'+id,'watermark:'+id,'last-ping:'+id,
    id,p.lat,lng,topic,observedAt(p.timestamp))
  ensure(outcome!==-1,400,'Timestamp too far in the future')
  if(outcome===0)return {ok:true,applied:false}
  localUpdates.emit('update','r:'+id)
  return {ok:true,applied:true,last_seen:now}
}
export async function cleanup(){
  await redis.eval(`
    local t=redis.call('TIME')
    local ids=redis.call('ZRANGEBYSCORE','seen','-inf',t[1]*1000+math.floor(t[2]/1000)-60000,'LIMIT',0,500)
    if #ids>0 then
      redis.call('ZREM','fleet',unpack(ids))
      redis.call('ZREM','seen',unpack(ids))
    end
    return #ids`,0)
}
export async function fix(id:string):Promise<Fix|null>{
  const raw=await redis.get('fix:'+id)
  return raw?JSON.parse(raw):null
}
// Redis GEO cells are quantized. Include a small margin, then check stored coordinates
// against the same spherical distance used by dispatch and ETA.
export async function nearest(p:Point,km:number,exclude?:string){
  const ids=await redis.geosearch('fleet','FROMLONLAT',p.lng,p.lat,
    'BYRADIUS',km*1.001+0.002,'km','ASC') as string[]
  if(!ids.length)return []
  const batches:Promise<(string|null)[]>[]=[]
  for(let i=0;i<ids.length;i+=512)
    batches.push(redis.mget(...ids.slice(i,i+512).map(id=>'fix:'+id)))
  const values=(await Promise.all(batches)).flat()
  const result:{id:string,distance_km:number}[]=[]
  for(let i=0;i<ids.length;i++){
    const value=values[i]
    if(!value||ids[i]===exclude)continue
    const d=distance(p,JSON.parse(value))
    if(d<=km)result.push({id:ids[i],distance_km:d})
  }
  return result.sort((a,b)=>a.distance_km-b.distance_km||a.id.localeCompare(b.id))
}
export async function nearby(p:Point,km:number){
  return (await nearest(p,km)).map(r=>r.id)
}
// Atomic one-minute windows start with the first request. Counters are shared
// across all replicas and expire even when the client disappears.
export async function limit(key:string,max:number,cost=1){
  if(!features.rateLimits)return
  const seconds=Number(await redis.eval(`
    local n=redis.call('INCRBY',KEYS[1],ARGV[2])
    if n==tonumber(ARGV[2]) then redis.call('EXPIRE',KEYS[1],60) end
    if n>tonumber(ARGV[1]) then return math.max(1,redis.call('TTL',KEYS[1])) end
    return 0`,1,'rate:v2:'+key,max,cost))
  if(seconds>0)throw Object.assign(new Error('Rate limit exceeded'),{statusCode:429,retryAfter:seconds})
}
export async function notify(id:string,rider?:string|null){
  localUpdates.emit('update','o:'+id)
  if(rider)localUpdates.emit('update','r:'+rider)
  // Commit is authoritative. Periodic SSE refresh repairs missed notifications.
  try{
    await redis.publish(topic,'o:'+id)
    if(rider)await redis.publish(topic,'r:'+rider)
  }catch{console.warn('Live notification missed',id)}
}
