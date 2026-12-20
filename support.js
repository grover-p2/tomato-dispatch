import {check,snapshot} from './store.js'
import {owned} from './orders.js'

// Multinomial naive Bayes intent model. Only tool selection uses predictions.
const training={
  track:'where is my order track delivery location status eta when will it arrive how far away food rider update show me current position time',
  delay:'why is my order late delayed delay reason taking too long what happened stuck slow waiting still not arrived yet overdue taking forever'
}
const words=s=>s.toLowerCase().match(/[a-z]+/g)||[]
const vocab=new Set(words(Object.values(training).join(' ')))
const models=Object.entries(training).map(([intent,s])=>{
  const tokens=words(s)
  const weight=new Map([...vocab].map(w=>[w,Math.log((1+tokens.filter(t=>t===w).length)/(tokens.length+vocab.size))]))
  return {intent,weight}
})
function predict(q){
  const tokens=words(q).filter(w=>vocab.has(w))
  check(tokens.length,400,'Ask about order status or delay')
  const score=m=>tokens.reduce((n,w)=>n+m.weight.get(w),0)
  return score(models[1])>score(models[0])?'delay':'track'
}
export function classify(o,now=Date.now()){
  const age=(now-o.changed)/1000
  if(['DELIVERED','CANCELLED'].includes(o.status)) return 'CLOSED'
  if(!o.paid) return 'PAYMENT_PENDING'
  if(o.rider_id && !o.location) return 'RIDER_OFFLINE'
  if(o.status==='PLACED' && age>=300) return 'RESTAURANT_CONFIRMATION'
  if(o.status==='ACCEPTED' && age>=1200) return 'PREPARATION'
  if(o.status==='READY' && !o.rider_id && age>=30) return 'WAITING_FOR_RIDER'
  if(o.status==='READY' && o.rider_id && age>=600) return 'AWAITING_PICKUP'
  if(o.status==='PICKED_UP' && age>=1800) return 'LONG_TRANSIT'
  return 'NO_CONFIRMED_DELAY'
}
const reasons={
  CLOSED:'This order is closed.', PAYMENT_PENDING:'Payment is pending.',
  RIDER_OFFLINE:'The rider has stopped sending location updates.',
  RESTAURANT_CONFIRMATION:'The restaurant has yet to accept the paid order.',
  PREPARATION:'The restaurant has not marked the food ready after 20 minutes.',
  WAITING_FOR_RIDER:'The food is ready and no rider has accepted yet.',
  AWAITING_PICKUP:'An assigned rider has not confirmed pickup after 10 minutes.',
  LONG_TRANSIT:'The order has been in transit for over 30 minutes.',
  NO_CONFIRMED_DELAY:'There is no confirmed delay reason in the order data.'
}
export function ask(user,{question,message,order_id}){
  const q=question??message
  check(typeof q==='string' && q.length<=500 && typeof order_id==='string',400,'Provide question and order_id')
  const intent=predict(q)
  const tools={
    getOrder:()=>snapshot(owned(user,order_id,true)),
    classifyDelay:classify
  }
  const o=tools.getOrder(), reason=tools.classifyDelay(o)
  const eta=o.eta_seconds>0?' Estimated arrival in '+Math.ceil(o.eta_seconds/60)+' min.':''
  const pos=o.location?' Rider at '+o.location.lat.toFixed(5)+', '+o.location.lng.toFixed(5)+'.':''
  return {order_id,status:o.status,intent,delay_reason:reason,eta_seconds:o.eta_seconds,
    tool_calls:['getOrder','classifyDelay'],
    answer:'Order status is '+o.status+'. '+(intent==='delay'?reasons[reason]:pos.trim())+eta}
}
