import {actor,order,one,run,atomic,uuid,check} from './store.js'
import {token} from './auth.js'

export function location(p) {
  check(Number.isFinite(p?.lat)&&Math.abs(p.lat)<=90 &&
    Number.isFinite(p?.lng)&&Math.abs(p.lng)<=180,400,'Invalid lat/lng')
  return p
}
export function createActor(role,p,capacity=1){
  const id=uuid()
  run('INSERT INTO actors(id,role,lat,lng,capacity) VALUES(?,?,?,?,?)',id,role,p.lat,p.lng,capacity)
  return {id,token:token(id,role),...(role==='rider'?{capacity}:{})}
}
export function seed(b){
  const p=location(b.near), capacity=b.rider_capacity??2
  check(Number.isInteger(capacity)&&capacity>=1&&capacity<=10,400,'Invalid rider_capacity')
  const result={}
  return atomic(()=>{
    for(const role of ['rider','restaurant','customer']){
      const n=b[role+'s']??0
      check(Number.isInteger(n)&&n>=0&&n<=1000,400,'Invalid actor count')
      result[role+'s']=Array.from({length:n},()=>createActor(role,p,capacity))
    }
    return result
  })
}
export function create(user,key,b){
  check(user.role==='customer',403,'Customer required')
  check(typeof key==='string' && key.trim() && key.length<=128,400,'Missing or invalid Idempotency-Key')
  const {restaurant_id,total}=b
  check(typeof restaurant_id==='string' && Number.isSafeInteger(total) && total>0,400,'Provide restaurant_id and positive integer total')
  const shop=actor(restaurant_id)
  check(shop?.role==='restaurant',404,'Restaurant not found')
  const {lat,lng}=location(b.delivery_location??b.dropoff??b.delivery_address??actor(user.id))
  return atomic(()=>{
    const old=one('SELECT * FROM orders WHERE customer_id=? AND idem=?',user.id,key)
    if(old){
      check(old.restaurant_id===restaurant_id && old.total===total && old.lat===lat && old.lng===lng,
        409,'Key already used with different order')
      return [200,old]
    }
    const id=uuid(),now=Date.now()
    run(`INSERT INTO orders(id,customer_id,restaurant_id,total,lat,lng,status,created,changed,idem)
      VALUES(?,?,?,?,?,?,'PLACED',?,?,?)`,id,user.id,restaurant_id,total,lat,lng,now,now,key)
    return [201,order(id)]
  })
}
export function owned(user,id,tracking=false){
  const o=order(id)
  check(o,404,'Order not found')
  check(user.role==='admin' || user.id===o.customer_id ||
    (!tracking && (o.restaurant_id===user.id||o.rider_id===user.id)),403,'Order access denied')
  return o
}
const flow={PLACED:'ACCEPTED',ACCEPTED:'READY',READY:'PICKED_UP',PICKED_UP:'DELIVERED'}
export function transition(user,id,next){
  check([...Object.values(flow),'CANCELLED'].includes(next),400,'Invalid target status')
  return atomic(()=>{
    const o=owned(user,id)
    const admin=user.role==='admin'
    if(next==='CANCELLED'){
      check(admin || user.id===o.restaurant_id || user.id===o.customer_id,403,'Cannot cancel')
      check(['PLACED','ACCEPTED','READY'].includes(o.status) &&
        (admin || o.status==='PLACED' || (user.id===o.restaurant_id && o.status==='ACCEPTED')),
        409,'Cancellation window closed')
      run("UPDATE offers SET state='cancelled' WHERE order_id=? AND state='pending'",id)
      run('DELETE FROM jobs WHERE order_id=?',id)
    } else {
      check(flow[o.status]===next && o.paid,409,'Illegal transition or payment pending')
      if(['READY','ACCEPTED'].includes(next)) check(admin||user.id===o.restaurant_id,403,'Restaurant required')
      else check(o.rider_id && (admin||o.rider_id===user.id),403,'Assigned rider required')
    }
    const now=Date.now()
    run('UPDATE orders SET status=?,changed=? WHERE id=?',next,now,id)
    if(next==='READY') run('INSERT INTO jobs VALUES(?,?)',id,now)
    return order(id)
  })
}
