import {evaluation} from './features.js'
import jwt from '@fastify/jwt'
import type {FastifyInstance,FastifyRequest} from 'fastify'
import {env,pool,tx} from './db.js'
import {ensure,type Point,type User,type Role} from './domain.js'
import {limit,redis} from './geo.js'

type Identity=Point & {id:string,role:Role,capacity:number}
declare module '@fastify/jwt' {
  interface FastifyJWT {payload:Omit<User,'exp'>,user:User}
}
declare module 'fastify' {
  interface FastifyContextConfig {locationPing?:boolean}
  interface FastifyRequest {identity:Identity|null}
}

export async function auth(app:FastifyInstance){
  const secret=env('JWT_SECRET')
  ensure(secret.length>=32&&secret!==env('WEBHOOK_SECRET'),500,'Independent JWT key required')
  app.decorateRequest('identity',null)
  await app.register(jwt,{
    secret,
    sign:{expiresIn:'24h',iss:'tomato',aud:'tomato-api',algorithm:'HS256'},
    verify:{allowedIss:'tomato',allowedAud:'tomato-api',algorithms:['HS256']}
  })
}
const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function budget(route:string){
  if(route.endsWith('/location'))return 180
  if(route.endsWith('/support/ask'))return 60
  if(route.endsWith('/track'))return 120
  if(route.endsWith('/offers'))return 1800
  return 1200
}
export async function protectedRoute(req:FastifyRequest){
  try{await req.jwtVerify()}catch{ensure(false,401,'Invalid or expired bearer token')}
  const {role,exp}=req.user
  ensure(typeof req.user.sub==='string'&&idPattern.test(req.user.sub)&&Number.isInteger(exp)&&exp>Date.now()/1000,
    401,'Invalid token claims')
  const sub=req.user.sub.toLowerCase()
  req.user.sub=sub
  const cacheable=req.routeOptions.config.locationPing===true&&role==='RIDER'
  const key='rider-auth:'+sub
  // Concurrent commands share a Redis pipeline. JWT verification still runs on each ping.
  const route=req.routeOptions.url!
  const [,cached]=await Promise.all([limit(sub+':'+req.method+':'+route,budget(route)),cacheable?redis.get(key):null])
  if(cached){
    const identity:Identity=JSON.parse(cached)
    ensure(identity.id===sub&&identity.role===role,401,'Invalid identity')
    req.identity=identity
    return
  }
  const {rows}=await pool.query<Identity>(
    'SELECT id,upper(role) AS role,capacity,lat,lng FROM actors WHERE id=$1',[sub])
  ensure(rows[0]&&rows[0].role===role,401,'Unknown identity or changed role')
  if(cacheable)await redis.set(key,JSON.stringify(rows[0]),'EX',30)
  req.identity=rows[0]
}
export function requireRole(user:User,...roles:Role[]){
  ensure(roles.includes(user.role),403,'Role not permitted')
}
export type Seed={riders:number,customers:number,restaurants:number,near:Point,rider_capacity:number}

// Equal-area spiral within 250 metres. Reflect at GEO latitude limits and wrap longitude.
export function startingPoint(near:Point,index:number,count:number):Point{
  const angle=index*Math.PI*(3-Math.sqrt(5))
  const degrees=0.25*Math.sqrt((index+0.5)/count)/111.32
  const latitude=near.lat+degrees*Math.sin(angle)
  const lat=latitude>85.05?170.1-latitude:latitude< -85.05?-170.1-latitude:latitude
  const longitude=near.lng+degrees*Math.cos(angle)/Math.cos(near.lat*Math.PI/180)
  return {lat,lng:(longitude+540)%360-180}
}
const roles={customers:'CUSTOMER',restaurants:'RESTAURANT',riders:'RIDER'} as const
export async function seed(app:FastifyInstance,b:Seed){
  ensure(evaluation,404,'Not found')
  return tx(async c=>{
    const result:Record<string,Array<{id:string,token:string,capacity?:number}>>={}
    for(const key of ['customers','restaurants','riders'] as const){
      const role=roles[key]
      const points=Array.from({length:b[key]},(_,i)=>
        role==='RIDER'?startingPoint(b.near,i,b.riders):b.near)
      const {rows}=await c.query<{id:string,capacity:number}>(`
        INSERT INTO actors(role,lat,lng,capacity)
        SELECT $1,p.lat,p.lng,$2 FROM unnest($3::float8[],$4::float8[]) AS p(lat,lng)
        RETURNING id,capacity`,[role.toLowerCase(),role==='RIDER'?b.rider_capacity:0,
          points.map(p=>p.lat),points.map(p=>p.lng)])
      ensure(rows.length===b[key],500,'Incomplete actor batch')
      result[key]=rows.map(({id,capacity})=>({id,token:app.jwt.sign({sub:id,role}),
        ...(role==='RIDER'?{capacity}:{})}))
    }
    return result
  })
}
