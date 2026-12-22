import {evaluation} from './features.js'
import Fastify from 'fastify'
import swagger from '@fastify/swagger'
import ui from '@fastify/swagger-ui'
import {auth,protectedRoute,requireRole,seed,type Seed} from './auth.js'
import {pool,getOrder} from './db.js'
import {ensure,authorize,type Point,type State,type Order} from './domain.js'
import {create,change,type Create} from './orders.js'
import {payment,verify,type Event} from './payments.js'
import {notify,ping,limit,redis,nearest,fix,type LocationInput} from './geo.js'
import {accept,inbox,reject,dispatchMetrics} from './dispatch.js'
import {snapshot,route,track,listen,shutdown,trackingReady} from './tracking.js'
import {ask,ops} from './support.js'

const app=Fastify({logger:{level:process.env.LOG_LEVEL??'info',redact:['req.headers.authorization','req.headers["x-signature"]','res.headers["set-cookie"]']},
  bodyLimit:65536,requestTimeout:15000,ajv:{customOptions:{coerceTypes:false,removeAdditional:false}}})
app.setErrorHandler((err,req,reply)=>{
  const e=err as Error & {statusCode?:number}
  const code=e.statusCode??500
  if(code===429)reply.header('Retry-After',String((e as {retryAfter?:number}).retryAfter??60))
  if(code>=500)req.log.error({name:e.name,status:code,causeCode:(e as {code?:string}).code},'Request failed')
  reply.status(code).send({error:{code,message:code>=500?'Service unavailable':e.message}})
})
app.setNotFoundHandler((_,reply)=>reply.code(404).send({error:{code:404,message:'Not found'}}))
app.addHook('preValidation',async req=>{
  if(req.method==='POST')ensure(Object.keys(req.query as object).length===0,400,'Unexpected query parameter')
})
await auth(app)
await app.register(swagger,{openapi:{info:{title:'Tomato Dispatch',version:'2.0.0'},
  components:{securitySchemes:{jwt:{type:'http',scheme:'bearer',bearerFormat:'JWT'}}}}})
await app.register(ui,{routePrefix:'/docs'})
app.get('/openapi.json',{schema:{hide:true}},()=>app.swagger())
let draining=false
app.get('/',{schema:{hide:true}},async(_,reply)=>reply.redirect('/docs'))
app.get('/health',async()=>({ok:true}))
// Concurrent probes share only an in-flight check, never a cached green result.
async function readiness(){
  const [db,cache,worker]=await Promise.allSettled([
    pool.query('SELECT j.lease_id,j.last_empty_at,j.last_full_at,j.last_incompatible_at,f.expired_at,f.radius_km FROM dispatch_jobs j,order_outbox,order_history,offers f LIMIT 0'),redis.ping(),redis.get('worker:alive')])
  const checks={postgres:db.status==='fulfilled',redis:cache.status==='fulfilled'&&cache.value==='PONG',
    worker:worker.status==='fulfilled'&&worker.value==='1'}
  ensure(Object.values(checks).every(Boolean),503,'Dependency unavailable')
  return {ok:true,checks}
}
let checking:ReturnType<typeof readiness>|undefined
app.get('/ready',async()=>{
  ensure(!draining&&trackingReady(),503,'Service unavailable')
  checking??=readiness().finally(()=>{checking=undefined})
  const result=await checking
  ensure(!draining&&trackingReady(),503,'Service unavailable')
  return result
})
const obj=(properties:Record<string,unknown>,required=Object.keys(properties))=>
  ({type:'object',properties,required,additionalProperties:false})
const str={type:'string',minLength:1,maxLength:128}
const uuid={type:'string',format:'uuid'}
const amount={type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER}
const count={type:'integer',minimum:0,maximum:1000}
const point=obj({lat:{type:'number',minimum:-85.05,maximum:85.05},lng:{type:'number',minimum:-180,maximum:180}})
const gps={
  ...obj({...point.properties,lon:point.properties.lng,
    timestamp:{description:'Observation time in Unix seconds, Unix milliseconds or RFC 3339',
      oneOf:[{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER},{type:'string',format:'date-time'}]}},
    ['lat']),
  oneOf:[{required:['lng']},{required:['lon']}]
}
const params=obj({id:uuid})
const orderSchema={type:'object',additionalProperties:true,properties:{
  id:uuid,restaurant_id:uuid,customer_id:uuid,rider_id:{...uuid,nullable:true},
  total:amount,status:{type:'string'},paid:{type:'boolean'},delivery_location:point,
  location:{type:'object',nullable:true,additionalProperties:true,
    properties:{...point.properties,at:{type:'number'}}},
  eta_seconds:{type:'integer',nullable:true}
}}
const orderResponse={200:orderSchema}
const secure={security:[{jwt:[]}]}
const idSchema={...secure,params}
type Id={Params:{id:string}}
const updated=async(o:Order)=>{await notify(o.id,o.rider_id);return snapshot(o)}
const identity={id:uuid,token:{type:'string'}}
const capacity={type:'integer',minimum:1,maximum:10}
const identities={type:'array',items:obj(identity)}
if(evaluation){
  app.post<{Body:Seed}>('/api/eval/actors',{
    onRequest:async req=>limit('eval:'+req.ip,600),
    schema:{summary:'Issue evaluation identities',body:obj({
      riders:count,restaurants:count,customers:count,near:point,rider_capacity:capacity
    }),response:{200:obj({
      riders:{type:'array',items:obj({...identity,capacity})},
      restaurants:identities,customers:identities
    })}}
  },async req=>{
    const {customers,restaurants,riders,rider_capacity}=req.body
    await limit('eval-rows:'+req.ip,60000,1+customers+restaurants+riders*(1+rider_capacity))
    return seed(app,req.body)
  })
}
// The webhook parser sees literal bytes, before JSON decoding or schema validation.
await app.register(async hooks=>{
  hooks.removeAllContentTypeParsers()
  hooks.addContentTypeParser('application/json',{parseAs:'buffer'},(req,raw,done)=>{
    try{
      const bytes=Buffer.from(raw)
      verify(bytes,String(req.headers['x-signature']??''))
      done(null,JSON.parse(bytes.toString('utf8')))
    }catch(e){
      if(e instanceof SyntaxError)done(Object.assign(e,{statusCode:400}))
      else done(e as Error)
    }
  })
  hooks.post<{Body:Event}>('/api/payments/webhook',{onRequest:async req=>limit('webhook:'+req.ip,6000),schema:{
    summary:'Payment provider — t=seconds,v1=hex HMAC-SHA256 of timestamp.rawBody',
    headers:{type:'object',properties:{'x-signature':str},required:['x-signature']},
    response:{200:obj({id:uuid,status:str,total:amount,paid:{type:'boolean'},
      updated_at:{type:'string',format:'date-time'},duplicate:{type:'boolean'}})},
    body:obj({id:{...str,pattern:'^(?=[\\s\\S]*\\S)[^\\x00]+$'},type:{type:'string',enum:['payment.succeeded']},data:obj({order_id:uuid,amount})})
  }},async req=>{
    const {order,duplicate}=await payment(req.body)
    if(!duplicate)await notify(order.id,order.rider_id)
    const {id,status,total,paid,updated_at}=order
    return {id,status,total,paid,updated_at,duplicate}
  })
})
await app.register(async api=>{
  api.addHook('onRequest',protectedRoute)
  api.addHook('preValidation',async req=>{
    if(!req.routeOptions.schema?.querystring)
      ensure(Object.keys(req.query as object).length===0,400,'Unexpected query parameter')
    if(req.method==='GET')ensure(req.body===undefined,400,'Unexpected body')
  })
  api.get('/me',{schema:{...secure,summary:'Authenticated identity and starting coordinates',
    response:{200:obj({id:uuid,role:{type:'string',enum:['CUSTOMER','RESTAURANT','RIDER','ADMIN']},
      capacity:{type:'integer'},starting_location:point})}}},async req=>{
    const actor=req.identity
    ensure(actor,401,'Missing identity')
    return {id:actor.id,role:actor.role,capacity:actor.capacity,
      starting_location:{lat:actor.lat,lng:actor.lng}}
  })
  api.post<{Body:Create}>('/orders',{schema:{...secure,summary:'Customer • place order in integer minor units',
    headers:{type:'object',properties:{'idempotency-key':str},required:['idempotency-key']},
    response:{...orderResponse,201:orderSchema},body:obj({restaurant_id:uuid,total:amount,delivery_location:point},['restaurant_id','total'])}},
    async(req,reply)=>{
      const {order,created}=await create(req.user,String(req.headers['idempotency-key']),req.body)
      reply.code(created?201:200)
      return snapshot(order)
    })
  api.get<Id>('/orders/:id',{schema:{...idSchema,response:orderResponse}},async req=>{
    const o=await getOrder(req.params.id)
    authorize(o,req.user)
    return snapshot(o)
  })
  api.post<Id & {Body:{status:State}}>('/orders/:id/status',{schema:{...idSchema,
    response:orderResponse,body:obj({status:{type:'string',enum:['PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED']}})}},
    async req=>updated(await change(req.user,req.params.id,req.body.status)))
  api.get<Id>('/orders/:id/track',{schema:{...idSchema,summary:'Customer SSE • latest order snapshot',
    response:{200:{description:'Bearer JWT for the owning customer. Default message events contain id, status, total, paid, rider_id, location, location_status, eta_seconds and eta_source. Reconnect for current state. Delivery and cancellation end the stream.',content:{'text/event-stream':{schema:{type:'string'}}}}}}},
    (req,reply)=>track(reply,req.params.id.toLowerCase(),req.user))
  api.post<{Body:{order_id:string,question:string}}>('/support/ask',{schema:{...secure,summary:'Ask about your order, arrival, pickup or delay',
    body:obj({order_id:uuid,question:{...str,maxLength:500,pattern:'\\S'}})}},
    req=>ask(req.user,req.body.order_id.toLowerCase(),req.body.question))
  api.get('/ops/dispatch',{schema:{...secure,summary:'Admin • unassigned READY age and recent capacity pressure',
    response:{200:obj({unassigned_ready:{type:'integer'},pending_offers:{type:'integer'},
      oldest_ready_seconds:{type:'number'},waiting_over_5s:{type:'integer'},waiting_over_30s:{type:'integer'},
      no_nearby_riders:{type:'integer'},capacity_blocked:{type:'integer'},route_incompatible:{type:'integer'}})}}},async req=>{
    requireRole(req.user,'ADMIN')
    return dispatchMetrics()
  })
  api.get('/ops/delays',{schema:secure},async req=>{
    requireRole(req.user,'ADMIN')
    return ops()
  })
  await api.register(async riders=>{
    riders.addHook('onRequest',async req=>requireRole(req.user,'RIDER'))
    riders.addHook('preHandler',async req=>{
      // Use one validated spelling for ownership, Redis keys and Pub/Sub.
      const params=req.params as {id:string,offerId?:string}
      params.id=params.id.toLowerCase()
      if(params.offerId)params.offerId=params.offerId.toLowerCase()
      ensure(req.user.sub===params.id,403,'Rider access denied')
    })
    riders.post<Id & {Body:LocationInput}>('/:id/location',{
      config:{locationPing:true},
      schema:{...idSchema,summary:'Submit a GPS fix every five seconds',body:gps,
        response:{200:obj({ok:{type:'boolean'},applied:{type:'boolean'},last_seen:{type:'integer'}},['ok','applied'])}}
    },req=>ping(req.params.id,req.body))
    riders.get<Id & {Querystring:{radius_km:string}}>('/:id/nearby',{
      schema:{...idSchema,summary:'Up to 100 other online riders, nearest first',
        querystring:obj({radius_km:{type:'string',pattern:'^[0-9]{1,3}([.][0-9]{1,6})?$'}}),
        response:{200:obj({riders:{type:'array',items:obj({id:uuid,distance_km:{type:'number'}})}})}}
    },async req=>{
      const radius=Number(req.query.radius_km)
      ensure(radius>0&&radius<=100,400,'radius_km must be greater than zero and at most 100')
      const origin=await fix(req.params.id)
      ensure(origin,409,'Send a current location first')
      return {riders:(await nearest(origin,radius,req.params.id)).slice(0,100)}
    })
    riders.get<Id>('/:id/route',{schema:idSchema},req=>route(req.params.id))
    riders.get<Id>('/:id/offers',{schema:{...idSchema,
      response:{200:obj({offers:{type:'array',items:obj({
        offer_id:uuid,order_id:uuid
      })}})}}},req=>inbox(req.params.id))
    riders.post<{Params:{id:string,offerId:string}}>('/:id/offers/:offerId/reject',
      {schema:{...secure,summary:'Decline a pending offer and request redispatch',params:obj({id:uuid,offerId:uuid})}},
      async req=>{
        ensure(req.body===undefined||(typeof req.body==='object'&&req.body!==null&&
          !Array.isArray(req.body)&&Object.keys(req.body).length===0),400,'Expected an empty request')
        return reject(req.params.id,req.params.offerId)
      })
    riders.post<{Params:{id:string,offerId:string}}>('/:id/offers/:offerId/accept',
      {schema:{...secure,response:orderResponse,params:obj({id:uuid,offerId:uuid})}},
      async req=>{
        ensure(req.body===undefined||(typeof req.body==='object'&&req.body!==null&&
          !Array.isArray(req.body)&&Object.keys(req.body).length===0),400,'Expected an empty request')
        return updated(await accept(req.params.id,req.params.offerId))
      })
  },{prefix:'/riders'})
},{prefix:'/api'})
await listen()
await app.listen({host:'0.0.0.0',port:Number(process.env.PORT??3000)})
async function drain(){
  if(draining)return
  draining=true
  const deadline=setTimeout(()=>process.exit(1),25000).unref()
  const closing=app.close()
  shutdown()
  await closing
  redis.disconnect()
  await pool.end()
  clearTimeout(deadline)
}
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{
  void drain().catch(()=>{app.log.error('Shutdown failed');process.exit(1)})
})


