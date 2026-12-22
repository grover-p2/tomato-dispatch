// Disposable stack only. Run once with every flag off, then once with flags on.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {api,base,inbox,claim,status,ping,ready,sleep,request} from '../scripts/client.mjs'

const enabled=process.env.EXPERIMENT==='on'
const admin={token:process.env.ADMIN_TOKEN}
const mode=enabled?'on':'off'
const result=(name,values)=>console.log('EXPERIMENT '+JSON.stringify({mode,name,...values}))
const at=(lat,offset=0)=>({lat:lat+offset,lng:enabled?70:72})
async function actors(lat,capacity=2,n=2){
  const {riders,customers:[c],restaurants:[s]}=await api('/eval/actors',null,
    {near:at(lat),riders:n,restaurants:1,customers:1,rider_capacity:capacity})
  const order=async offset=>{
    const o=await api('/orders',c,{restaurant_id:s.id,total:300,delivery_location:at(lat,offset)},
      {'Idempotency-Key':randomUUID()})
    return ready(c,s,o)
  }
  return {riders,c,order}
}
async function find(riders,o){
  for(let i=0;i<100;i++){
    for(const r of riders){
      const f=(await inbox(r)).find(f=>f.order_id===o.id)
      if(f)return {r,f}
    }
    await sleep(80)
  }
  assert.fail('No matching offer')
}
const cancel=orders=>Promise.all(orders.map(o=>status(o,admin,'CANCELLED')))
const trip=r=>api('/riders/'+r.id+'/route',r)

test('experiment quotas are atomic across replicas, scoped by identity and route',async()=>{
  const {riders:[a,b]}=await actors(9)
  const origins=[base,process.env.SECOND_API||base]
  async function sample(i){
    const res=await fetch(origins[i%2]+'/api/riders/'+a.id+'/location',{method:'POST',
      headers:{Authorization:'Bearer '+a.token,'Content-Type':'application/json'},
      body:JSON.stringify(at(9)),signal:AbortSignal.timeout(15000)})
    const body=await res.json()
    if(res.status===429){
      assert.equal(body.error.code,429)
      const wait=Number(res.headers.get('retry-after'))
      assert.ok(wait>0&&wait<=60)
    }else{assert.equal(res.status,200);assert.equal(body.applied,true)}
    return res.status
  }
  // One minute's worth of normal samples can even arrive in a single burst.
  const normal=await Promise.all(Array.from({length:12},(_,i)=>sample(i)))
  assert.ok(normal.every(code=>code===200))
  const burst=await Promise.all(Array.from({length:188},(_,i)=>sample(i)))
  const blocked=burst.filter(code=>code===429).length
  assert.equal(blocked,enabled?20:0)
  assert.deepEqual(await inbox(a),[])
  assert.equal((await ping(b,at(9))).applied,true)
  result('quota',{submitted:200,blocked,normalAccepted:normal.length,otherRiderAndInboxOK:true})
})

test('experiment opposite destinations and a nearby alternative',async()=>{
  const {riders:[a,b],order}=await actors(11)
  await ping(a,at(11))
  await ping(b,at(11,.009))
  const first=await order(.04)
  await api(claim(a,(await find([a],first)).f),a,{})
  const solo=(await trip(a)).distance_km
  const second=await order(-.04)
  const {r,f}=await find([a,b],second)
  assert.equal(r.id,enabled?b.id:a.id)
  await api(claim(r,f),r,{})
  const [one,two]=await Promise.all([trip(a),trip(b)])
  const total=one.distance_km+two.distance_km
  assert.ok(enabled?total<solo*2.3:total>solo*2.9)
  result('opposingRoutes',{combinedPlannedKm:+total.toFixed(3),firstRiderStops:one.stops.length})
  await cancel([first,second])
})

test('experiment aligned deliveries share slots and both customer ETAs match the route',async()=>{
  const {riders:[a,b],order,c}=await actors(12)
  await ping(a,at(12))
  await ping(b,at(12,.01))
  const first=await order(.01)
  await api(claim(a,(await find([a],first)).f),a,{})
  const before=await api('/orders/'+first.id,c)
  const second=await order(.015)
  const {r,f}=await find([a,b],second)
  assert.equal(r.id,a.id)
  await api(claim(r,f),r,{})
  const route=await trip(a)
  assert.equal(route.stops.length,4)
  for(const o of [first,second]){
    const drop=route.stops.find(s=>s.order_id===o.id&&s.action==='DROPOFF')
    const view=await api('/orders/'+o.id,c)
    assert.equal(drop.eta_seconds,view.eta_seconds)
    if(o===first)assert.equal(view.eta_seconds,before.eta_seconds+120)
  }
  result('alignedRoutes',{stops:route.stops.length,eta:route.stops.filter(x=>x.action==='DROPOFF').map(x=>x.eta_seconds)})
  await cancel([first,second])
})

test('experiment surge is local, nearest-first and bounded by free slots',async()=>{
  const {riders:[near,outer,beyond],order}=await actors(13,1,3)
  const cold=await actors(15,1,1)
  await ping(near,at(13,.005))
  await ping(outer,at(13,.06))
  await ping(beyond,at(13,.08))
  await ping(cold.riders[0],at(15,.06))
  const first=await order(.01)
  const winner=await find([near,outer],first)
  assert.equal(winner.r.id,near.id)
  const more=await Promise.all(Array.from({length:6},()=>order(.01)))
  const quiet=await cold.order(.01)
  await sleep(2200)
  const counts=await Promise.all([near,outer,beyond,cold.riders[0]].map(async r=>(await inbox(r)).length))
  assert.deepEqual(counts,[1,enabled?1:0,0,0])
  result('regionalSupply',{hotOffers:counts[0]+counts[1],outsideMax:counts[2],quietExpanded:counts[3]})
  if(enabled){
    const [held]=await inbox(outer)
    const chosen=more.find(o=>o.id===held.order_id)
    await cancel(more.filter(o=>o!==chosen))
    // Pressure has subsided. Rechecking the pending offer must retain 8 km.
    await sleep(2600)
    assert.equal((await api(claim(outer,held),outer,{})).rider_id,outer.id)
    await cancel([first,chosen,quiet])
  }else await cancel([first,...more,quiet])
})

test('incompatible reservations on separate slots cannot race past the route check',{skip:!enabled},async()=>{
  const {riders:[a],order}=await actors(16,2,1)
  await ping(a,at(16))
  const orders=await Promise.all([order(-.04),order(.04)])
  for(let i=0;i<60&&!(await inbox(a)).length;i++)await sleep(100)
  await sleep(900)
  // Either order can win the first reservation.
  const held=(await inbox(a))
  assert.equal(held.length,1)
  const chosen=held[0]
  await api(claim(a,chosen),a,{})
  await sleep(900)
  assert.equal((await inbox(a)).length,0)
  await cancel(orders)
})

test('rider movement between offer and acceptance rechecks the detour',{skip:!enabled},async()=>{
  const {riders:[a,b],order}=await actors(17)
  await ping(a,at(17))
  const first=await order(.018)
  await api(claim(a,(await find([a],first)).f),a,{})
  await status(first,a,'PICKED_UP')
  const second=await order(.019)
  const {f}=await find([a],second)
  await ping(a,at(17,.009))
  await ping(b,at(17,.012))
  assert.equal((await request(claim(a,f),a,{})).code,409)
  const fresh=await find([b],second)
  await api(claim(b,fresh.f),b,{})
  await status(first,a,'DELIVERED')
  await cancel([second])
})
