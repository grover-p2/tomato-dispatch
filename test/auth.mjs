import test from 'node:test'
import assert from 'node:assert/strict'
import {base,request,api,place,ping} from '../scripts/client.mjs'

const body={riders:100,restaurants:3,customers:4,near:{lat:28.61,lng:77.21},rider_capacity:2}
const seed=data=>request('/eval/actors',null,data)
function failure(res,code){
  assert.equal(res.code,code)
  assert.equal(res.data.error.code,code)
  assert.ok(res.data.error.message)
}
test('readiness, health and interactive OpenAPI',async()=>{
  assert.ok((await (await fetch(base+'/health')).json()).ok)
  const ready=await (await fetch(base+'/ready')).json()
  assert.deepEqual(ready.checks,{postgres:true,redis:true,worker:true})
  assert.equal((await fetch(base+'/docs')).status,200)
  const spec=await (await fetch(base+'/openapi.json')).json()
  assert.ok(spec.paths['/api/eval/actors'].post.responses['200'])
})
test('schema rejects out-of-range, fractional and extra fields',async()=>{
  for(const invalid of [{riders:-1},{riders:1.5},{riders:1001},{riders:'2'},
      {rider_capacity:0},{customers:null},{restaurants:-1},{admin:true},
      {near:{lat:91,lng:0}},{near:{lat:0,lng:200}},{near:{lat:0}}]){
    failure(await seed({...body,...invalid}),400)
  }
  const zero=await seed({...body,riders:0,restaurants:0,customers:0})
  assert.deepEqual(zero.data,{riders:[],customers:[],restaurants:[]})
})
test('exact counts, fresh JWT identities, capacity and resource controls',async()=>{
  const {code,data}=await seed(body)
  assert.equal(code,200)
  assert.deepEqual(Object.keys(data).sort(),['customers','restaurants','riders'])
  const ids=new Set(),positions=new Set()
  for(const key of ['riders','customers','restaurants']){
    assert.equal(data[key].length,body[key])
    for(const actor of data[key]){
      assert.deepEqual(Object.keys(actor).sort(),key==='riders'?['capacity','id','token']:['id','token'])
      const claims=JSON.parse(Buffer.from(actor.token.split('.')[1],'base64url'))
      assert.equal(claims.sub,actor.id)
      assert.equal(claims.role,key.slice(0,-1).toUpperCase())
      assert.ok(claims.exp>Date.now()/1000)
      const me=await api('/me',actor)
      assert.equal(me.id,actor.id)
      assert.equal(me.role,claims.role)
      ids.add(actor.id)
      if(key==='riders'){
        assert.equal(actor.capacity,2)
        assert.equal(me.capacity,2)
        const {lat,lng}=me.starting_location
        assert.ok(Math.hypot(lat-body.near.lat,(lng-body.near.lng)*Math.cos(body.near.lat*Math.PI/180))*111320<251)
        positions.add(lat+','+lng)
      }
    }
  }
  assert.equal(ids.size,107)
  assert.equal(positions.size,100)
  const [c,d]=data.customers,[s,t]=data.restaurants,[r,b]=data.riders
  failure(await request('/me'),401)
  failure(await request('/me',{token:c.token+'x'}),401)
  failure(await request('/me?extra=true',c),400)
  failure(await request('/orders/not-a-uuid',c),400)
  failure(await request('/ops/delays',s),403)
  failure(await request('/riders/'+r.id+'/offers',c),403)
  failure(await request('/riders/'+r.id+'/location',b,body.near),403)
  failure(await request('/riders/'+r.id+'/location',r,{lat:99,lng:0}),400)
  await ping(r,{lat:25,lng:77})
  const o=await place(c,s)
  for(const user of [d,t,r])failure(await request('/orders/'+o.id,user),403)
  assert.equal((await api('/orders/'+o.id,s)).id,o.id)
  assert.equal((await api('/orders/'+o.id,c)).id,o.id)
  await api('/orders/'+o.id+'/status',c,{status:'CANCELLED'})
  if(process.env.ADMIN_TOKEN){
    const admin={token:process.env.ADMIN_TOKEN}
    assert.equal((await api('/me',admin)).role,'ADMIN')
    assert.ok(Array.isArray((await api('/ops/delays',admin)).orders))
  }else if(process.env.CI)assert.fail('Missing admin JWT')
})
test('disabled eval is absent from routes and documentation',{skip:!process.env.DISABLED_URL&&!process.env.CI},async()=>{
  const url=process.env.DISABLED_URL
  const res=await fetch(url+'/api/eval/actors',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  failure({code:res.status,data:await res.json()},404)
  const docs=await (await fetch(url+'/openapi.json')).json()
  assert.ok(!docs.paths['/api/eval/actors'])
})
