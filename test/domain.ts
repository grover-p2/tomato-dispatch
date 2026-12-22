import test from 'node:test'
import assert from 'node:assert/strict'
import {plan,transition,surgeRadius,searchRadius,routeFits,type Order,type User} from '../src/domain.js'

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
test('only expand for significant unmet local demand',()=>{
  assert.equal(surgeRadius(20,18,5,8,4,1.5),5)
  assert.equal(surgeRadius(3,0,5,8,4,1.5),5)
  assert.equal(surgeRadius(6,4,5,8,4,1.5),8)
})
test('age, incompatible routes and a hot cell widen searches only within the cap',()=>{
  const fresh={age_ms:0,route_blocked:false,retried:false}
  assert.equal(searchRadius({...fresh,age_ms:4999},5,8,false,false),5)
  assert.equal(searchRadius({...fresh,age_ms:5000},5,8,false,false),8)
  assert.equal(searchRadius({...fresh,age_ms:65000},5,5,true,false),5)
  assert.equal(searchRadius({...fresh,route_blocked:true},3,7,false,false),7)
  assert.equal(searchRadius(fresh,5,8,true,true),5)
  assert.equal(searchRadius({...fresh,retried:true},5,8,true,true),8)
})

test('both pickup and drop distance and incremental ETA constrain admission',()=>{
  const p={lat:28.61,lng:77.2}
  const a:Order={...o,status:'READY'},b={...a,id:'b'}
  const bounds={pickupKm:2,dropKm:3,maxDetourSeconds:300}
  assert.ok(routeFits(p,[a],b,bounds))
  assert.ok(!routeFits(p,[a],{...b,shop_lat:28.66},bounds))
  assert.ok(!routeFits(p,[a],{...b,lat:28.7},bounds))
  assert.ok(!routeFits(p,[a],b,{...bounds,maxDetourSeconds:119}))
  assert.ok(!routeFits({lat:28.639,lng:77.2},[{...a,status:'PICKED_UP'}],{...b,shop_lat:28.633}, {...bounds,maxDetourSeconds:5}))
})

import {classify,type Evidence} from '../src/delays.js'
test('classify only observed conditions at inclusive stage boundaries',()=>{
  const state:Evidence={status:'READY',rider_id:null,paid:true,age_seconds:0,timed_out:false,empty_search:false,offline:false}
  const reason=(x:Partial<Evidence>)=>classify({...state,...x})
  assert.equal(reason({age_seconds:7200}),'UNKNOWN')
  assert.equal(reason({empty_search:true}),'RIDER_UNAVAILABLE')
  assert.equal(reason({no_capacity:true}),'RIDER_UNAVAILABLE')
  assert.equal(reason({route_blocked:true}),'RIDER_UNAVAILABLE')
  assert.equal(reason({rider_id:'r',route_blocked:true}),'UNKNOWN')
  assert.equal(reason({timed_out:true}),'OFFER_TIMEOUT')
  assert.equal(reason({status:'PLACED',paid:false}),'PAYMENT_PENDING')
  assert.equal(reason({status:'CANCELLED',paid:false}),'UNKNOWN')
  assert.equal(reason({rider_id:'a',offline:true}),'RIDER_OFFLINE')
  for(const [status,rider_id,age_seconds,expected] of [
    ['ACCEPTED',null,1200,'RESTAURANT_PREPARATION'],['READY','a',600,'PICKUP_DELAY'],
    ['PICKED_UP','a',1800,'DELIVERY_DELAY']] as const){
    assert.equal(reason({status,rider_id,age_seconds:age_seconds-1}),'UNKNOWN')
    assert.equal(reason({status,rider_id,age_seconds}),expected)
  }
})
