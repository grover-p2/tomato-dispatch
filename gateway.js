import {order,snapshot,all} from './store.js'

const channels=new Map()
function send(res,data){
  if(res.writableLength>65536) return res.destroy()
  const json=JSON.stringify(data)
  if(res.last===json) return
  res.last=json
  res.write('data: '+json+'\n\n')
  if(['CANCELLED','DELIVERED'].includes(data.status)) res.end()
}
export function subscribe(res,o,exp){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store, no-transform',
    'X-Accel-Buffering':'no','Connection':'keep-alive'})
  const clients=channels.get(o.id)||new Set()
  clients.add(res)
  channels.set(o.id,clients)
  const expiry=setTimeout(()=>res.end(),exp*1000-Date.now())
  res.once('close',()=>{
    clearTimeout(expiry)
    clients.delete(res)
    if(!clients.size) channels.delete(o.id)
  })
  send(res,snapshot(o))
}
export function publish(o){
  const clients=channels.get(o.id)
  if(!clients) return
  const data=snapshot(o)
  for(const res of clients) send(res,data)
}
export function ping(id){
  if(channels.size) for(const o of all("SELECT * FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')",id)) publish(o)
}
// Refresh silence transitions even if no more pings arrive.
setInterval(()=>{
  for(const id of channels.keys()) publish(order(id))
},2000).unref()
setInterval(()=>{
  for(const clients of channels.values()) for(const res of clients) res.write(': keepalive\n\n')
},15000).unref()
