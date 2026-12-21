import {getOrder,pool} from './db.js'
import {snapshot,type Snapshot} from './tracking.js'
import {authorize,ensure,type User} from './domain.js'
import {redis} from './geo.js'

const words=(s:string)=>s.toLowerCase().match(/[a-z]+/g)??[]
const samples=[
  'where is my order show location track delivery eta when will it arrive status rider food update how far away',
  'why is my order late delivery delayed reason delay taking too long waiting still not arrived yet slow stuck overdue'
].map(words)
const vocab=new Set(samples.flat())
const model=samples.map(tokens=>new Map([...vocab].map(w=>
  [w,Math.log((tokens.filter(x=>x===w).length+1)/(tokens.length+vocab.size))])))
function intent(q:string){
  const tokens=words(q).filter(w=>vocab.has(w))
  ensure(tokens.length,400,'Ask about order location or delay')
  const scores=model.map(weights=>tokens.reduce((n,w)=>n+weights.get(w)!,0))
  return scores[1]>scores[0]?'delay':'track'
}
function classify(o:Pick<Snapshot,'status'|'updated_at'|'rider_id'|'paid'|'location'>){
  const age=(Date.now()-o.updated_at.getTime())/1000
  if(['DELIVERED','CANCELLED'].includes(o.status))return 'CLOSED'
  if(!o.paid)return 'PAYMENT_PENDING'
  if(o.rider_id&&!o.location)return 'LOCATION_UNAVAILABLE'
  if(o.status==='PLACED'&&age>=300)return 'RESTAURANT_CONFIRMATION'
  if(o.status==='ACCEPTED'&&age>=1200)return 'PREPARATION'
  if(o.status==='READY'&&age>=30&&!o.rider_id)return 'WAITING_FOR_RIDER'
  if(o.status==='READY'&&age>=600&&o.rider_id)return 'AWAITING_PICKUP'
  if(o.status==='PICKED_UP'&&age>=1800)return 'LONG_TRANSIT'
  return 'NO_CONFIRMED_DELAY'
}
const reasons={
  CLOSED:'The order is closed.',PAYMENT_PENDING:'Payment is pending.',
  LOCATION_UNAVAILABLE:'There is no current rider location.',
  RESTAURANT_CONFIRMATION:'The restaurant has not confirmed the paid order.',
  PREPARATION:'Preparation has exceeded 20 minutes.',
  WAITING_FOR_RIDER:'Food is ready and no rider has accepted yet.',
  AWAITING_PICKUP:'Pickup has not been confirmed after ten minutes.',
  LONG_TRANSIT:'The order has been in transit for at least 30 minutes.',
  NO_CONFIRMED_DELAY:'No cause of delay is confirmed by the current data.'
}
export async function ask(user:User,id:string,q:string){
  const kind=intent(q)
  const tools={
    getOrder:async()=>{
      const o=await getOrder(id)
      authorize(o,user,true)
      return snapshot(o)
    },
    classifyDelay:classify
  }
  const o=await tools.getOrder()
  const reason=tools.classifyDelay(o)
  const position=o.location?' Rider at '+o.location.lat.toFixed(5)+', '+o.location.lng.toFixed(5)+'.':''
  const eta=o.eta_seconds?' Estimated arrival in '+Math.ceil(o.eta_seconds/60)+' min.':''
  return {order_id:id,status:o.status,intent:kind,delay_reason:reason,eta_seconds:o.eta_seconds,
    tool_calls:['getOrder','classifyDelay'],
    answer:'Order status is '+o.status+'.'+(kind==='delay'?' '+reasons[reason]:position)+eta}
}
export async function ops(){
  const {rows}=await pool.query(`SELECT id,status,rider_id,updated_at,paid FROM orders
    WHERE status NOT IN ('CANCELLED','DELIVERED') ORDER BY updated_at LIMIT 500`)
  const fixes=rows.length?await redis.mget(...rows.map(o=>'fix:'+o.rider_id)):[]
  return {orders:rows.map((o,i)=>({order_id:o.id,status:o.status,
    delay_reason:classify({...o,location:fixes[i]?JSON.parse(fixes[i]!):null})}))}
}
