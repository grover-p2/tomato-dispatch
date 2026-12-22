export type Role = 'CUSTOMER'|'RESTAURANT'|'RIDER'|'ADMIN'
export type User = {sub:string,role:Role,exp:number}
export type Point = {lat:number,lng:number}
export type State = 'PLACED'|'ACCEPTED'|'READY'|'PICKED_UP'|'DELIVERED'|'CANCELLED'
export type Order = Point & {
  id:string,customer_id:string,restaurant_id:string,rider_id:string|null,
  total:number,paid:boolean,status:State,created_at:Date,updated_at:Date,
  shop_lat:number,shop_lng:number
}
export function ensure(ok:unknown,statusCode:number,message:string):asserts ok {
  if(!ok) throw Object.assign(new Error(message),{statusCode})
}
export function authorize(o:Order,u:User,tracking=false){
  const customer=u.role==='CUSTOMER'&&o.customer_id===u.sub
  const restaurant=u.role==='RESTAURANT'&&o.restaurant_id===u.sub
  const assigned=u.role==='RIDER'&&o.rider_id===u.sub&&o.status!=='CANCELLED'
  ensure(u.role==='ADMIN'||customer||(!tracking&&(restaurant||assigned)),403,'Order access denied')
}
const next:Partial<Record<State,State>>={
  PLACED:'ACCEPTED',ACCEPTED:'READY',READY:'PICKED_UP',PICKED_UP:'DELIVERED'
}
export function transition(o:Order,u:User,to:State){
  authorize(o,u)
  const admin=u.role==='ADMIN'
  if(to==='CANCELLED'){
    ensure(admin||u.role==='RESTAURANT'||u.role==='CUSTOMER',403,'Cannot cancel')
    ensure(o.status==='PLACED'||(o.status==='ACCEPTED'&&(admin||u.role==='RESTAURANT'))||
      (admin&&o.status==='READY'),409,'Cancellation window closed')
    return
  }
  ensure(o.paid&&next[o.status]===to,409,'Illegal transition or unpaid order')
  if(to==='READY'||to==='ACCEPTED'){
    ensure(u.role==='RESTAURANT'&&o.restaurant_id===u.sub,403,'Owning restaurant required')
  }else{
    ensure(u.role==='RIDER'&&o.rider_id===u.sub,403,'Assigned rider required')
  }
}
export function distance(a:Point,b:Point){
  const r=Math.PI/180
  const h=Math.sin((a.lat-b.lat)*r/2)**2+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin((a.lng-b.lng)*r/2)**2
  return 12742*Math.asin(Math.sqrt(Math.min(1,h)))
}
export const shop=(o:Order)=>({lat:o.shop_lat,lng:o.shop_lng})
export const travel=(km:number)=>Math.ceil(km*225)
type Stop=Point & {order_id:string,action:'PICKUP'|'DROPOFF',eta_seconds:number}
export function plan(start:Point,orders:Order[]){
  let best={distance_km:Infinity,stops:[] as Stop[]}
  function visit(at:Point,left:Order[],km:number,seconds:number,stops:Stop[]){
    if(km>=best.distance_km) return
    if(!left.length){ best={distance_km:km,stops};return }
    const choices=left.map(o=>{
      const target=o.status==='READY'?shop(o):o
      return {o,target,d:distance(at,target)}
    }).sort((a,b)=>a.d-b.d)
    for(const {o,target,d} of choices){
      const pickup=o.status==='READY'
      const eta=seconds+travel(d)+(pickup?120:0)
      const stop:Stop={lat:target.lat,lng:target.lng,order_id:o.id,
        action:pickup?'PICKUP':'DROPOFF',eta_seconds:eta}
      const remaining=left.filter(x=>x.id!==o.id)
      if(pickup)remaining.push({...o,status:'PICKED_UP'})
      visit(stop,remaining,km+d,eta,[...stops,stop])
      if(orders.length>2)break
    }
  }
  visit(start,orders,0,0,[])
  return best
}
export function routeFits(start:Point,existing:Order[],next:Order,
    bounds:{pickupKm:number,dropKm:number,maxDetourSeconds:number}){
  if(!existing.length)return true
  if(existing.some(o=>distance(o,next)>bounds.dropKm||
    (o.status==='READY'&&distance(shop(o),shop(next))>bounds.pickupKm)))return false
  // Use exactly the same stop ordering as the tracking endpoint, including tie breaks.
  const sorted=(orders:Order[])=>[...orders].sort((a,b)=>a.id.localeCompare(b.id))
  const combined=plan(start,sorted([...existing,next])).stops
  const baseline=[...plan(start,sorted(existing)).stops,...plan(start,[next]).stops]
  return combined.every(stop=>{
    const solo=baseline.find(s=>s.order_id===stop.order_id&&s.action===stop.action)
    return !!solo&&stop.eta_seconds-solo.eta_seconds<=bounds.maxDetourSeconds
  })
}
export function surgeRadius(demand:number,free:number,normal:number,expanded:number,
    minDemand:number,ratio:number){
  return demand>=minDemand&&demand>free&&demand>=free*ratio?expanded:normal
}

// The cell's slot count is only an upper bound. A failed route search is
// stronger evidence for that order. Waiting time is measured from READY.
export function searchRadius(job:{age_ms:number,route_blocked:boolean,retried:boolean},
    normal:number,maximum:number,hot:boolean,olderWaiting:boolean){
  if(job.age_ms>=5000||job.route_blocked)return maximum
  // A new arrival can still use a local slot. Give previous searches one
  // turn at the wider fleet before a newcomer competes for those riders.
  return hot&&(!olderWaiting||job.retried)?maximum:normal
}
