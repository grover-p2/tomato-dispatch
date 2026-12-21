import test from 'node:test'
import assert from 'node:assert/strict'
import {plan,transition,surgeRadius,type Order,type User} from '../src/domain.js'

const o:Order={id:'a',customer_id:'c',restaurant_id:'s',rider_id:null,lat:28.64,lng:77.2,
  shop_lat:28.62,shop_lng:77.2,paid:false,total:500,status:'PLACED',created_at:new Date(),updated_at:new Date()}
const s:User={sub:'s',role:'RESTAURANT',exp:1}
test('payment, ownership, pickup and terminal states',()=>{
  assert.throws(()=>transition(o,s,'ACCEPTED'))
  transition({...o,paid:true},s,'ACCEPTED')
  assert.throws(()=>transition({...o,paid:true},s,'READY'))
  assert.throws(()=>transition({...o,paid:true,status:'READY'},s,'PICKED_UP'))
  for(const status of ['DELIVERED','CANCELLED'] as const)
    assert.throws(()=>transition({...o,paid:true,status},s,'CANCELLED'))
})
test('shortest feasible paired trip and ETA',()=>{
  const a:Order={...o,status:'READY'}
  const b:Order={...a,id:'b',lat:28.63}
  const p=plan({lat:28.61,lng:77.2},[a,b])
  assert.deepEqual(p.stops.map(x=>x.action),['PICKUP','PICKUP','DROPOFF','DROPOFF'])
  assert.equal(p.stops[2].order_id,'b')
  assert.ok(p.stops[3].eta_seconds>p.stops[2].eta_seconds)
})
test('surge expands at 20',()=>{
  assert.equal(surgeRadius(19,5,8),5)
  assert.equal(surgeRadius(20,5,8),8)
})
