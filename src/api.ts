import Fastify from 'fastify'
import swagger from '@fastify/swagger'
import ui from '@fastify/swagger-ui'
import {auth,protectedRoute,seed,type Seed} from './auth.js'
import {pool,getOrder} from './db.js'
import {ensure,authorize,type Point,type State,type Order} from './domain.js'
import {create,change,payment,verify,type Create,type Event} from './orders.js'
import {notify,ping,limit,redis} from './geo.js'
import {accept} from './dispatch.js'
import {snapshot,route,track,listen,shutdown} from './tracking.js'
import {ask,ops} from './support.js'

const app=Fastify({logger:{level:process.env.LOG_LEVEL??'info',redact:['req.headers.authorization']},
  bodyLimit:65536,requestTimeout:15000,ajv:{customOptions:{coerceTypes:false,removeAdditional:false}}})
app.setErrorHandler((err,req,reply)=>{
  const e=err as Error & {statusCode?:number}
  const code=e.statusCode??500
  if(code>=500)req.log.error({err},'Request failed')
  reply.status(code).send({error:{code,message:code>=500?'Service unavailable':e.message}})
})
app.setNotFoundHandler((_,reply)=>reply.code(404).send({error:{code:404,message:'Not found'}}))
await auth(app)
await app.register(swagger,{openapi:{info:{title:'Tomato Dispatch',version:'2.0.0'},
  components:{securitySchemes:{jwt:{type:'http',scheme:'bearer',bearerFormat:'JWT'}}}}})
await app.register(ui,{routePrefix:'/docs'})
app.get('/openapi.json',{schema:{hide:true}},()=>app.swagger())
app.get('/health',async()=>({ok:true}))
app.get('/ready',async()=>{
  await pool.query('SELECT 1 FROM dispatch_jobs LIMIT 1')
  ensure(await redis.get('worker:alive'),503,'Worker offline')
  return {ok:true}
})
const obj=(properties:Record<string,unknown>,required=Object.keys(properties))=>
  ({type:'object',properties,required,additionalProperties:false})
const str={type:'string',minLength:1,maxLength:128}
const uuid={type:'string',format:'uuid'}
const amount={type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER}
const count={type:'integer',minimum:0,maximum:1000,default:0}
const point=obj({lat:{type:'number',minimum:-85.05,maximum:85.05},lng:{type:'number',minimum:-180,maximum:180}})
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
app.post<{Body:Seed}>('/api/eval/actors',{schema:{summary:'Evaluation identities',body:obj({
  riders:count,restaurants:count,customers:count,near:point,
  rider_capacity:{type:'integer',minimum:1,maximum:10,default:2}},['near'])}},async req=>{
    await limit('eval:'+req.ip,30)
    return seed(app,req.body)
})
// The webhook parser sees literal bytes, before JSON decoding or schema validation.
await app.register(async hooks=>{
  hooks.removeContentTypeParser('application/json')
  hooks.addContentTypeParser('application/json',{parseAs:'buffer'},(req,raw,done)=>{
    try{
      verify(Buffer.from(raw),String(req.headers['x-signature']??''))
      done(null,JSON.parse(raw.toString('utf8')))
    }catch(e){
      if(e instanceof SyntaxError)done(Object.assign(e,{statusCode:400}))
      else done(e as Error)
    }
  })
  hooks.post<{Body:Event}>('/api/payments/webhook',{schema:{
    summary:'Payment provider — t=seconds,v1=hex HMAC-SHA256 of timestamp.rawBody',
    headers:{type:'object',properties:{'x-signature':str},required:['x-signature']},
    response:orderResponse,body:obj({id:str,type:{type:'string',enum:['payment.succeeded']},data:obj({order_id:uuid,amount})})
  }},async req=>updated(await payment(req.body)))
})
await app.register(async api=>{
  api.addHook('onRequest',protectedRoute)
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
    response:orderResponse,body:obj({status:{type:'string',enum:['ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED']}})}},
    async req=>updated(await change(req.user,req.params.id,req.body.status)))
  api.get<Id>('/orders/:id/track',{schema:{...idSchema,summary:'Customer SSE • latest order snapshot',
    response:{200:{description:'SSE order data frames',content:{'text/event-stream':{schema:{type:'string'}}}}}}},
    (req,reply)=>track(reply,req.params.id,req.user))
  api.post<{Body:{order_id:string,question:string}}>('/support/ask',{schema:{...secure,
    body:obj({order_id:uuid,question:{...str,maxLength:500}})}},
    req=>ask(req.user,req.body.order_id,req.body.question))
  api.get('/ops/delays',{schema:secure},async req=>{
    ensure(req.user.role==='admin',403,'Admin required')
    return ops()
  })
  await api.register(async riders=>{
    riders.addHook('onRequest',async req=>{
      ensure(req.user.role==='rider'&&req.user.sub===(req.params as Id['Params']).id,403,'Rider access denied')
    })
    riders.post<Id & {Body:Point}>('/:id/location',{schema:{...idSchema,body:point}},async req=>{
      await ping(req.params.id,req.body)
      return {ok:true}
    })
    riders.get<Id>('/:id/route',{schema:idSchema},req=>route(req.params.id))
    riders.get<Id>('/:id/offers',{schema:{...idSchema,response:{200:obj({offers:{type:'array',items:obj({offer_id:uuid,order_id:uuid,expires_at:{type:'string',format:'date-time'}})}})}}},async req=>({
      offers:(await pool.query(`SELECT id offer_id,order_id,expires_at FROM offers
        WHERE rider_id=$1 AND state='PENDING' AND expires_at>clock_timestamp() ORDER BY expires_at`,
        [req.params.id])).rows
    }))
    riders.post<{Params:{id:string,offerId:string}}>('/:id/offers/:offerId/accept',
      {schema:{...secure,response:orderResponse,params:obj({id:uuid,offerId:uuid})}},
      async req=>updated(await accept(req.params.id,req.params.offerId)))
  },{prefix:'/riders'})
},{prefix:'/api'})
await listen()
await app.listen({host:'0.0.0.0',port:Number(process.env.PORT??3000)})
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{
  shutdown()
  await app.close()
  redis.disconnect()
  await pool.end()
})