import {EventEmitter} from 'node:events'
import {Redis} from 'ioredis'
import {env} from './db.js'
import {ensure,type Point} from './domain.js'
export const redisUrl=env('REDIS_URL')
export const redis=new Redis(redisUrl,{maxRetriesPerRequest:1,enableOfflineQueue:false,commandTimeout:2000})
redis.on('error',e=>console.error('Redis connection',e.message))
export const localUpdates=new EventEmitter()
export const topic='tomato:updates'
export type Fix=Point & {at:number}
const write=`
local t=redis.call('TIME')
local ms=t[1]*1000+math.floor(t[2]/1000)
redis.call('GEOADD',KEYS[1],ARGV[3],ARGV[2],ARGV[1])
redis.call('ZADD',KEYS[2],ms,ARGV[1])
redis.call('SET',KEYS[3],cjson.encode({lat=tonumber(ARGV[2]),lng=tonumber(ARGV[3]),at=ms}),'PX',60000)
redis.call('PUBLISH',ARGV[4],'r:'..ARGV[1])
return ms`
export async function ping(id:string,p:Point){
  await redis.eval(write,3,'fleet','seen','fix:'+id,id,p.lat,p.lng,topic)
  localUpdates.emit('update','r:'+id)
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
export async function nearby(p:Point,km:number){
  const ids=await redis.geosearch('fleet','FROMLONLAT',p.lng,p.lat,'BYRADIUS',km,'km','ASC') as string[]
  if(!ids.length)return []
  const live=await redis.mget(...ids.map(id=>'fix:'+id))
  return ids.filter((_,i)=>live[i])
}
export async function limit(key:string,max:number){
  const count=Number(await redis.eval(`
    local n=redis.call('INCR',KEYS[1])
    if n==1 then redis.call('EXPIRE',KEYS[1],60) end
    return n`,1,'rate:'+key))
  ensure(count<=max,429,'Rate limit exceeded')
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