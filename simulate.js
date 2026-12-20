import {api,isolated,near,ping,ready,claim,inbox,status,sleep} from './client.js'
import assert from 'node:assert/strict'

const count=Number(process.env.ORDERS||process.argv.find(x=>/^\d+$/.test(x))||200)
const close=process.argv.includes('--isolated')?await isolated():null
async function pool(items,fn){
  let cursor=0
  await Promise.all(Array.from({length:16},async()=>{
    while(cursor<items.length){
      const i=cursor++
      await fn(items[i],i)
    }
  }))
}
async function simulate(){
  const {riders,customers,restaurants}=await api('/eval/actors',null,{
    riders:100,restaurants:10,customers:100,near,rider_capacity:2})
  const ids=new Set(),assigned=new Set(),delivered=new Set(),loads=new Map()
  const start=Date.now()
  let tick=0,peak=0
  async function move(){
    tick++
    await pool(riders,(r,i)=>ping(r,{lat:near.lat+0.01*Math.sin(i+tick/5),
      lng:near.lng+0.01*Math.cos(3*i+tick/5)}))
  }
  await move()
  const timer=setInterval(()=>move().catch(err=>{console.error(err);process.exitCode=1}),5000)
  try{
    await pool(Array.from({length:count}),async(_,i)=>{
      const o=await ready(customers[i%100],restaurants[i%10])
      ids.add(o.id)
    })
    assert.equal(ids.size,count)
    while(delivered.size<count){
      assert.ok(Date.now()-start<120000,'Simulation exceeded two minutes')
      const batch=[]
      await pool(riders,async r=>{
        const offers=await inbox(r)
        await Promise.all(offers.filter(x=>ids.has(x.order_id)).map(async x=>{
          const o=await api(claim(r,x),r,{})
          assert.equal(o.rider_id,r.id)
          assert.equal(o.id,x.order_id)
          assert.ok(!assigned.has(o.id),'Duplicate assignment')
          assigned.add(o.id)
          const load=(loads.get(r.id)||0)+1
          loads.set(r.id,load)
          peak=Math.max(peak,load)
          assert.ok(load<=r.capacity,'Capacity exceeded')
          batch.push([o,r])
        }))
      })
      if(!batch.length){await sleep(200);continue}
      await pool(batch,([o,r])=>status(o,r,'PICKED_UP'))
      await sleep(5100)
      await pool(batch,async([o,r])=>{
        const done=await status(o,r,'DELIVERED')
        assert.equal(done.status,'DELIVERED')
        loads.set(r.id,loads.get(r.id)-1)
        delivered.add(o.id)
      })
      console.log(delivered.size+'/'+count+' delivered')
    }
    console.log(JSON.stringify({riders:riders.length,orders:ids.size,uniqueAssignments:assigned.size,
      delivered:delivered.size,peakLoad:peak,pingRounds:tick,elapsedMs:Date.now()-start}))
  } finally { clearInterval(timer) }
}
try{await simulate()}finally{if(close) await close()}
