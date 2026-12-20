import jwt from '@fastify/jwt'
import type {FastifyInstance,FastifyRequest} from 'fastify'
import {env,tx} from './db.js'
import {ensure,type Point,type User} from './domain.js'
import {limit} from './geo.js'

declare module '@fastify/jwt' {
  interface FastifyJWT {payload:Omit<User,'exp'>,user:User}
}
export async function auth(app:FastifyInstance){
  const secret=env('JWT_SECRET')
  ensure(secret.length>=32&&secret!==env('WEBHOOK_SECRET'),500,'Independent JWT key required')
  await app.register(jwt,{secret,sign:{expiresIn:'24h',iss:'tomato',algorithm:'HS256'},
    verify:{allowedIss:'tomato',algorithms:['HS256']}})
}
export async function protectedRoute(req:FastifyRequest){
  try{await req.jwtVerify()}catch{ensure(false,401,'Invalid or expired bearer token')}
  await limit(req.user.sub,1200)
}
export type Seed={riders:number,customers:number,restaurants:number,near:Point,rider_capacity:number}
export async function seed(app:FastifyInstance,b:Seed){
  ensure(process.env.ENABLE_EVAL==='true',404,'Not found')
  return tx(async c=>{
    const result:Record<string,unknown[]>={}
    for(const role of ['customer','restaurant','rider'] as const){
      const key=`${role}s` as const
      const {rows}=await c.query(`INSERT INTO actors(role,lat,lng,capacity)
        SELECT $1,$2,$3,$4 FROM generate_series(1,$5::int) RETURNING id,capacity`,
        [role,b.near.lat,b.near.lng,role==='rider'?b.rider_capacity:0,b[key]])
      result[key]=rows.map(({id,capacity})=>({id,token:app.jwt.sign({sub:id,role}),
        ...(role==='rider'?{capacity}:{})}))
    }
    return result
  })
}