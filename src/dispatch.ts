import {pool,tx,getOrder,type Client} from './db.js'
import {features} from './features.js'
import {ensure,shop,distance,routeFits,type Order,type Point} from './domain.js'
import {nearby,fix} from './geo.js'

type Lease={order_id:string,lease_id:string}
export type RegionalLease=Lease & {lat:number,lng:number}
export type DispatchJob=Lease & {radius:number}

// A token fences one decision. Re-publishing after a slow queue must not
// invalidate the original delivery. schedule, rejection and exhaustion rotate it.
export async function lease(){
  const {rows}=await pool.query<RegionalLease>(`
    WITH chosen AS (
      SELECT order_id FROM dispatch_jobs WHERE due_at<=now() AND lease_until<=now()
      ORDER BY due_at,order_id LIMIT 64 FOR UPDATE SKIP LOCKED
    ), claimed AS (
    UPDATE dispatch_jobs j SET lease_until=now()+interval '5 seconds',lease_id=COALESCE(j.lease_id,gen_random_uuid())
    FROM chosen WHERE chosen.order_id=j.order_id RETURNING j.order_id,j.lease_id)
    SELECT c.*,d.shop_lat lat,d.shop_lng lng FROM claimed c JOIN details d ON d.id=c.order_id`)
  return rows
}

export async function exhausted(job:DispatchJob){
  // If this write fails, the original five-second lease still expires.
  await pool.query(`UPDATE dispatch_jobs SET lease_id=NULL,lease_until='-infinity',
    due_at=clock_timestamp()+least(30,2^least(5,failures))*interval '1 second',
    failures=least(failures+1,30) WHERE order_id=$1 AND lease_id=$2`,
    [job.order_id,job.lease_id])
}

async function schedule(c:Client,id:string,offer?:string,empty=false){
  // Recheck a pending rider every two seconds without extending the deadline.
  await c.query(`UPDATE dispatch_jobs SET lease_id=NULL,lease_until='-infinity',failures=0,
    last_empty_at=CASE WHEN $3::boolean THEN clock_timestamp() END,
    due_at=CASE WHEN $2::uuid IS NULL THEN clock_timestamp()+(0.5+random()*0.2)*interval '1 second'
      ELSE least(clock_timestamp()+interval '2 seconds',(SELECT expires_at FROM offers WHERE id=$2))
      END WHERE order_id=$1`,[id,offer??null,empty])
}

// The actor row serializes decisions spanning different physical slots.
// A fresh statement after taking that lock sees the previous holder's commit.
async function compatible(c:Client,rider:string,start:Point,order:Order){
  if(!features.batching)return true
  const {rows}=await c.query<Order>(`SELECT d.id,d.lat,d.lng,d.shop_lat,d.shop_lng,d.status
    FROM offers f JOIN details d ON d.id=f.order_id
    WHERE f.rider_id=$1 AND f.order_id<>$2 AND f.state IN ('PENDING','ACCEPTED')`,
    [rider,order.id])
  return routeFits(start,rows,order,features)
}

async function reserve(c:Client,order:Order,candidates:string[],radius:number){
  const id=order.id
  if(!candidates.length)return
  // Keep the parent order and schedule locks, but release rejected candidates.
  await c.query('SAVEPOINT candidate')
  while(candidates.length){
    const {rows}=await c.query<{rider_id:string,slot:number}>(`
      SELECT s.rider_id,s.slot
      FROM unnest($1::uuid[]) WITH ORDINALITY AS rank(id,pos)
      JOIN rider_slots s ON s.rider_id=rank.id
      JOIN actors a ON a.id=s.rider_id
      LEFT JOIN (SELECT rider_id,max(expires_at) last_try FROM offers
                 WHERE order_id=$2 GROUP BY rider_id) history ON history.rider_id=s.rider_id
      WHERE NOT EXISTS (SELECT 1 FROM offers b WHERE b.rider_id=s.rider_id
        AND b.slot=s.slot AND b.state IN ('PENDING','ACCEPTED'))
      ORDER BY history.last_try ASC NULLS FIRST,rank.pos,s.slot
      LIMIT 1 FOR NO KEY UPDATE OF a,s SKIP LOCKED`,[candidates,id])
    const slot=rows[0]
    if(!slot)return
    const current=await fix(slot.rider_id)
    if(!current||distance(shop(order),current)>radius||
       !await compatible(c,slot.rider_id,current,order)){
      await c.query('ROLLBACK TO SAVEPOINT candidate')
      candidates=candidates.filter(r=>r!==slot.rider_id)
      continue
    }
    // A stale discovery snapshot cannot bypass either partial unique index.
    const booked=await c.query<{id:string}>(`INSERT INTO offers(order_id,rider_id,slot)
      SELECT id,$2,$3 FROM orders WHERE id=$1 AND status='READY' AND paid AND rider_id IS NULL
      ON CONFLICT DO NOTHING RETURNING id`,[id,slot.rider_id,slot.slot])
    return booked.rows[0]?.id
  }
}

export async function dispatch({order_id:id,lease_id:token,radius}:DispatchJob){
  if(!id||!token)return
  const snapshot=await pool.query<{rider_id:string|null,live:boolean,lat:number,lng:number}>(`
    SELECT f.rider_id,f.expires_at>clock_timestamp() live,d.shop_lat lat,d.shop_lng lng
    FROM dispatch_jobs j JOIN details d ON d.id=j.order_id
    LEFT JOIN offers f ON f.order_id=d.id AND f.state='PENDING'
    WHERE j.order_id=$1 AND j.lease_id=$2 AND j.due_at<=clock_timestamp()`,[id,token])
  const before=snapshot.rows[0]
  if(!before)return
  // Do the potentially large GEO search outside the SQL lock interval.
  const watching=before.live&&before.rider_id&&await fix(before.rider_id)
  const candidates=watching?[]:await nearby(before,radius)
  await tx(async c=>{
    const order=await getOrder(id,c)
    const owned=await c.query(`SELECT 1 FROM dispatch_jobs WHERE order_id=$1
      AND lease_id=$2 AND due_at<=clock_timestamp() FOR UPDATE`,[id,token])
    if(!owned.rowCount)return
    if(order.status!=='READY'||order.rider_id||!order.paid){
      await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1',[id])
      return
    }
    const pending=await c.query<{id:string,rider_id:string,live:boolean}>(`
      SELECT id,rider_id,expires_at>clock_timestamp() AS live FROM offers
      WHERE order_id=$1 AND state='PENDING' FOR UPDATE`,[id])
    const prev=pending.rows[0]
    if(prev){
      if(prev.live&&await fix(prev.rider_id))return schedule(c,id,prev.id)
      await c.query("UPDATE offers SET state='EXPIRED' WHERE id=$1 AND state='PENDING'",[prev.id])
    }
    const offer=await reserve(c,order,candidates,radius)
    await schedule(c,id,offer,!watching&&candidates.length===0)
  })
}

export async function inbox(rider:string){
  if(!await fix(rider))return {offers:[]}
  const {rows}=await pool.query(`
    SELECT f.id offer_id,f.order_id,f.expires_at FROM offers f JOIN orders o ON o.id=f.order_id
    WHERE f.rider_id=$1 AND f.state='PENDING' AND f.expires_at>clock_timestamp()
      AND o.status='READY' AND o.rider_id IS NULL AND o.paid ORDER BY f.expires_at,f.id`,[rider])
  return {offers:rows}
}

export async function accept(rider:string,offer:string){
  try{
    const result=await tx(async c=>{
      // This lookup identifies the parent only. No eligibility decision uses it.
      const item=await c.query<{order_id:string}>(
        'SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2',[offer,rider])
      ensure(item.rowCount,404,'Offer not found')
      const id=item.rows[0].order_id
      const o=await getOrder(id,c)
      ensure(o.status==='READY'&&!o.rider_id&&o.paid,409,'Order unavailable')
      await c.query('SELECT order_id FROM dispatch_jobs WHERE order_id=$1 FOR UPDATE',[id])
      const held=await c.query(`SELECT id FROM offers WHERE id=$1 AND order_id=$2
        AND rider_id=$3 AND state='PENDING' FOR UPDATE`,[offer,id,rider])
      ensure(held.rowCount,409,'Offer closed')
      await c.query('SELECT id FROM actors WHERE id=$1 FOR NO KEY UPDATE',[rider])
      const current=await fix(rider)
      ensure(current,409,'Rider offline')
      if(!await compatible(c,rider,current,o)){
        // Movement or a pickup can change the route while the offer is pending.
        const revoked=await c.query(`UPDATE offers SET state='CANCELLED'
          WHERE id=$1 AND state='PENDING' AND expires_at>clock_timestamp()`,[offer])
        ensure(revoked.rowCount,409,'Offer expired')
        await c.query(`UPDATE dispatch_jobs SET lease_id=NULL,lease_until='-infinity',
          due_at=clock_timestamp() WHERE order_id=$1`,[id])
        return null
      }
      // The reservation already owns one unique physical slot. Convert it in place.
      const won=await c.query(`UPDATE offers SET state='ACCEPTED' WHERE id=$1 AND order_id=$2
        AND rider_id=$3 AND state='PENDING' AND expires_at>clock_timestamp()`,[offer,id,rider])
      ensure(won.rowCount,409,'Offer expired')
      const assigned=await c.query(`UPDATE orders SET rider_id=$2,updated_at=clock_timestamp()
        WHERE id=$1 AND rider_id IS NULL AND status='READY' AND paid`,[id,rider])
      ensure(assigned.rowCount===1,409,'Order unavailable')
      await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1',[id])
      return getOrder(id,c)
    })
    ensure(result,409,'Route changed, offer withdrawn')
    return result
  }catch(err){
    if((err as {code?:string}).code==='P3001')ensure(false,409,'Offer expired')
    throw err
  }
}


export async function reject(rider:string,offer:string){
  return tx(async c=>{
    const item=await c.query<{order_id:string}>(
      'SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2',[offer,rider])
    ensure(item.rowCount,404,'Offer not found')
    const id=item.rows[0].order_id
    const o=await getOrder(id,c)
    ensure(o.status==='READY'&&!o.rider_id,409,'Order unavailable')
    const schedule=await c.query(`UPDATE dispatch_jobs SET due_at=clock_timestamp(),
      lease_id=NULL,lease_until='-infinity',failures=0 WHERE order_id=$1`,[id])
    ensure(schedule.rowCount,409,'Offer closed')
    const changed=await c.query(`UPDATE offers SET state='CANCELLED'
      WHERE id=$1 AND rider_id=$2 AND state='PENDING' AND expires_at>clock_timestamp()`,[offer,rider])
    ensure(changed.rowCount,409,'Offer closed')
    return {offer_id:offer,order_id:id,rejected:true}
  })
}

