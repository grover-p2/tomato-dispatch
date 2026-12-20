import {one,all,run,order,actor,atomic,uuid,km,check} from './store.js'
import {parentPort,workerData} from 'node:worker_threads'

const normal = Number(process.env.RADIUS_KM || 5)
const surge = Number(process.env.SURGE_RADIUS_KM || normal)
check(normal>0 && normal<=surge && surge<=100,500,'Invalid radius')
const load = `(SELECT count(*) FROM orders o WHERE o.rider_id=a.id
  AND o.status IN ('READY','PICKED_UP'))`

function nearest(shop,id,now,radius) {
  // 0.05 degree latitude strips, bounded longitude index scans, exact sphere distance.
  const dy = radius/110
  const dx = Math.abs(shop.lat)+dy>=90 ? 180 :
    dy/Math.cos((Math.abs(shop.lat)+dy)*Math.PI/180)
  const span = dx>=180 || Math.abs(shop.lng)+dx>=180 ? 360 : dx
  let best
  for(let band=Math.floor((shop.lat+90-dy)*20);band<=Math.floor((shop.lat+90+dy)*20);band++){
    const candidates = all(`SELECT a.id,lat,lng,
      (SELECT max(expires) FROM offers WHERE order_id=? AND rider_id=a.id) AS previous
      FROM actors a WHERE role='rider' AND band=? AND lng BETWEEN ? AND ? AND seen>?
      AND ${load} + (SELECT count(*) FROM offers WHERE rider_id=a.id AND state='pending'
        AND expires>?) < capacity`,id,band,shop.lng-span,shop.lng+span,now-60000,now)
    for(const r of candidates) {
      const distance = km(r,shop)
      if(distance>radius) continue
      const rank = r.previous || 0
      if(!best || rank<best.rank || (rank===best.rank && distance<best.distance))
        best={id:r.id,rank,distance}
    }
  }
  return best
}
export function dispatch() {
  if(!one('SELECT 1 FROM jobs WHERE due<=? LIMIT 1',Date.now())) return false
  return atomic(()=>{
    const now=Date.now()
    const job=one('SELECT * FROM jobs WHERE due<=? ORDER BY due LIMIT 1',now)
    if(!job) return false
    const id=job.order_id, o=order(id)
    run("UPDATE offers SET state='expired' WHERE order_id=? AND state='pending' AND expires<=?",id,now)
    if(o.status!=='READY'||o.rider_id) {
      run('DELETE FROM jobs WHERE order_id=?',id)
      return true
    }
    const busy=surge>normal && one('SELECT 1 FROM jobs WHERE due<=? LIMIT 1 OFFSET 19',now)
    const next=nearest(actor(o.restaurant_id),id,now,busy?surge:normal)
    const due=Date.now()+(next?30000:750)
    if(next) run("INSERT INTO offers VALUES(?,?,?,?,'pending')",uuid(),id,next.id,due)
    run('UPDATE jobs SET due=? WHERE order_id=?',due,id)
    return true
  })
}
export function accept(rider,id) {
  return atomic(()=>{
    const now=Date.now()
    const offer=one('SELECT * FROM offers WHERE id=? AND rider_id=?',id,rider)
    check(offer,404,'Offer not found')
    check(offer.state==='pending' && offer.expires>now,409,'Offer closed or expired')
    check(one(`SELECT 1 FROM actors a WHERE id=? AND seen>? AND ${load}<capacity`,rider,now-60000),
      409,'Rider offline or full')
    const oid=offer.order_id
    check(run(`UPDATE orders SET rider_id=?,changed=? WHERE id=? AND rider_id IS NULL
      AND status='READY' AND paid=1`,rider,now,oid).changes,409,'Unavailable order')
    run("UPDATE offers SET state='accepted' WHERE id=?",id)
    run('DELETE FROM jobs WHERE order_id=?',oid)
    return order(oid)
  })
}
if(parentPort && workerData?.dispatch) {
  function pump(){
    let busy=false
    for(let i=0;i<10;i++) if(!(busy=dispatch())) break
    setTimeout(pump,busy?5:100)
  }
  pump()
}
