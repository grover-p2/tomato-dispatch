import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {api,claim,event,inbox,ping,sign,sleep,status} from './client.mjs'

async function delivery(log){
  const near={lat:20+Math.random()*4,lng:73+Math.random()*5}
  const {riders:[r,b],restaurants:[shop],customers:[customer]}=await api('/eval/actors',null,
    {riders:2,restaurants:1,customers:1,near,rider_capacity:2})
  await ping(r,near)
  await ping(b,{...near,lat:near.lat+0.01})
  log('Two riders online · first at the restaurant, second about 1.1 km away')
  const key=randomUUID()
  const place=()=>api('/orders',customer,{restaurant_id:shop.id,total:24900,
    delivery_location:{...near,lat:near.lat+0.02}},{'Idempotency-Key':key})
  const [order,retry]=await Promise.all([place(),place()])
  if(order.id!==retry.id)throw Error('Order mismatch')
  log(order.status+' · two concurrent requests created one order · '+order.id)
  const raw=event(order)
  const pay=()=>api('/payments/webhook',null,raw,sign(raw))
  if((await pay()).duplicate||!(await pay()).duplicate)throw Error('Payment mismatch')
  log('Payment verified · duplicate webhook ignored')
  log((await status(order,shop,'ACCEPTED')).status)
  const start=Date.now()
  log((await status(order,shop,'READY')).status+' · waiting for the worker')
  let offer
  while(!offer&&Date.now()-start<15000){
    offer=(await inbox(r)).find(x=>x.order_id===order.id)
    if(!offer)await sleep(150)
  }
  if(!offer)throw Error('No offer received in 15 seconds. Check worker logs.')
  log('Nearest rider received offer after '+(Date.now()-start)+' ms · '+offer.offer_id)
  const assigned=await api(claim(r,offer),r,{})
  if(assigned.rider_id!==r.id)throw Error('Assignment mismatch')
  log('Assigned to '+r.id)
  log((await status(order,r,'PICKED_UP')).status)
  await ping(r,{...near,lat:near.lat+0.012})
  log((await api('/support/ask',customer,{order_id:order.id,question:'Where is my order?'})).answer)
  log((await status(order,r,'DELIVERED')).status)
}

const html=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tomato · Local dispatch</title>
<style>
body{margin:8vh auto;max-width:710px;padding:0 5%;background:#fffaf4;color:#282420;font:16px/1.55 system-ui}
header{display:flex;align-items:center;gap:18px}strong{margin-right:auto;color:#b32615;font-size:22px}
a{color:inherit}h1{font-size:clamp(30px,5vw,48px);letter-spacing:-.05em;margin-bottom:0}
button{background:#b32615;border:0;color:white;border-radius:10px;padding:13px 24px;font:bold 16px system-ui;cursor:pointer}
button:disabled{opacity:.6}ol{padding-left:25px}li{padding:10px 0;border-bottom:1px solid #dfd6cb;overflow-wrap:anywhere}
li::marker{color:#b32615}li:last-child{font-weight:600}
</style><header><strong>Tomato</strong><a href="http://127.0.0.1:3000/docs">API docs</a><a href="http://127.0.0.1:3000/ready">Readiness</a></header>
<h1>Test a local delivery</h1><p>Each run creates a customer, a restaurant and two riders in your local database. Watch a signed mock payment, dispatch and delivery. No money changes hands.</p>
<button>Run delivery</button><ol aria-live="polite"></ol>
<script>
const button=document.querySelector('button'),list=document.querySelector('ol')
function add(line){const row=document.createElement('li');row.textContent=line;list.append(row)}
button.onclick=async()=>{
  button.disabled=true;list.replaceChildren()
  try{
    const res=await fetch('/run',{method:'POST',headers:{'X-Tomato-Local':'1'}})
    if(!res.ok)throw Error('Run unavailable · HTTP '+res.status)
    const reader=res.body.pipeThrough(new TextDecoderStream()).getReader()
    let pending=''
    for(;;){
      const {done,value}=await reader.read()
      if(done)break
      const lines=(pending+value).split('\\n')
      pending=lines.pop()
      lines.forEach(add)
    }
  }catch(e){add(e.message)}finally{button.disabled=false}
}
</script></html>`
let busy=false
createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('X-Frame-Options','DENY')
  if(!['127.0.0.1:3100','localhost:3100'].includes(req.headers.host))return res.writeHead(403).end()
  if(req.method==='GET'&&req.url==='/health')return res.end('ok')
  if(req.method==='GET'&&req.url==='/')return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html)
  if(req.method!=='POST'||req.url!=='/run'||req.headers['x-tomato-local']!=='1')return res.writeHead(403).end()
  if(busy)return res.writeHead(409).end()
  busy=true
  res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'})
  try{await delivery(line=>res.write(line+'\n'))}
  catch(e){res.write('Stopped · '+e.message+'\n')}
  finally{busy=false;res.end()}
}).listen(3100,'0.0.0.0')

