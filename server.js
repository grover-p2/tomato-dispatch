import http from 'node:http'
import {Worker} from 'node:worker_threads'
import {pathToFileURL} from 'node:url'
import {run,all,check,snapshot,db,routePlan} from './store.js'
import {authenticate,payment} from './auth.js'
import {location,seed,create,transition,owned,createActor} from './orders.js'
import {accept} from './dispatch.js'
import {subscribe,publish,ping} from './gateway.js'
import {ask,classify} from './support.js'
import {spec,docs} from './docs.js'

const buckets=new Map()
function limit(id,max){
  const now=Date.now()
  let b=buckets.get(id)
  if(!b || b.until<=now) buckets.set(id,b={until:now+60000,n:0})
  check(++b.n<=max,429,'Rate limit exceeded')
}
setInterval(()=>{for(const [k,v] of buckets) if(v.until<=Date.now()) buckets.delete(k)},60000).unref()
async function read(req){
  const chunks=[]
  let n=0
  for await(const chunk of req){
    n+=chunk.length
    check(n<=65536,413,'Request too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
function parse(raw){
  let b
  try{b=JSON.parse(raw.toString())}catch{check(false,400,'Invalid JSON')}
  check(b && typeof b==='object' && !Array.isArray(b),400,'Expected JSON object')
  return b
}
function reply(res,status,value){
  res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'})
  res.end(JSON.stringify(value))
}
async function route(req,res){
  const path=req.url.split('?')[0]
  const get=req.method==='GET', post=req.method==='POST'
  const ok=(value,status=200)=>reply(res,status,value)
  const update=o=>{publish(o);if(o.rider_id) ping(o.rider_id);ok(snapshot(o))}
  if(get && path==='/health') return ok({ok:true})
  if(get && path==='/openapi.json') return ok(spec)
  if(get && ['/','/docs','/docs/'].includes(path)){
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
    return res.end(docs)
  }
  if(post && path==='/api/eval/actors'){
    check(process.env.ENABLE_EVAL==='true',404,'Not found')
    limit('seed:'+req.socket.remoteAddress,30)
    return ok(seed(parse(await read(req))))
  }
  if(post && path==='/api/payments/webhook')
    return update(payment(await read(req),req.headers['x-signature'],parse))
  const user=authenticate(req.headers.authorization)
  limit(user.id,1200)
  const body=async()=>parse(await read(req))
  if(post && path==='/api/orders'){
    const [status,o]=create(user,req.headers['idempotency-key'],await body())
    return ok(snapshot(o),status)
  }
  if(post && path==='/api/support/ask') return ok(ask(user,await body()))
  if(get && path==='/api/ops/delays'){
    check(user.role==='admin',403,'Admin required')
    return ok({orders:all("SELECT * FROM orders WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP') ORDER BY changed LIMIT 500")
      .map(o=>({order_id:o.id,status:o.status,delay_reason:classify(snapshot(o))}))})
  }
  const orderPath=/^\/api\/orders\/([^/]+)(?:\/(status|track))?$/.exec(path)
  if(orderPath){
    const [,id,action]=orderPath
    if(get && !action) return ok(snapshot(owned(user,id)))
    if(get && action==='track') return subscribe(res,owned(user,id,true),user.exp)
    if(post && action==='status') return update(transition(user,id,(await body()).status))
  }
  const riderPath=/^\/api\/riders\/([^/]+)\/(location|offers|route)(?:\/([^/]+)\/accept)?$/.exec(path)
  if(riderPath){
    const [,id,action,offer]=riderPath
    check(user.role==='rider' && id===user.id,403,'Rider access denied')
    if(get && action==='route' && !offer) return ok(routePlan(id))
    if(post && action==='location' && !offer){
      const {lat,lng}=location(await body())
      run('UPDATE actors SET lat=?,lng=?,seen=? WHERE id=?',lat,lng,Date.now(),id)
      ping(id)
      return ok({ok:true})
    }
    if(action==='offers'){
      if(get && !offer) return ok({offers:all(`SELECT id AS offer_id,order_id,expires AS expires_at_ms
        FROM offers WHERE rider_id=? AND state='pending' AND expires>? ORDER BY expires`,id,Date.now())})
      if(post && offer) return update(accept(id,offer))
    }
  }
  check(false,404,'Not found')
}
export function start(address=Number(process.env.PORT||3000)){
  const worker=new Worker(new URL('./dispatch.js',import.meta.url),{workerData:{dispatch:true}})
  const server=http.createServer((req,res)=>{
    route(req,res).catch(e=>{
      if(res.headersSent) return res.destroy()
      if(!e.status) console.error(e)
      reply(res,e.status||500,{error:{code:e.status||500,message:e.status?e.message:'Internal error'}})
    })
  })
  server.on('close',()=>worker.terminate())
  return server.listen(address,()=>console.log('Tomato listening on',address))
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv[2]==='admin'){
    console.log(createActor('admin',{lat:0,lng:0}).token)
    db.close()
  } else start()
}
