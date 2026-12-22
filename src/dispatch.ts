import {signal} from './signals.js'
import {pool,tx,getOrder,type Client} from './db.js'
import {maxRadius} from './surge.js'
import {features} from './features.js'
import {ensure,shop,distance,routeFits,type Order,type Point} from './domain.js'
import {nearby,fix} from './geo.js'

type Lease={order_id:string,lease_id:string}
export type RegionalLease=Lease & Point & {age_ms:number,route_blocked:boolean,retried:boolean}
export type DispatchJob=Lease & {radius:number}

// A token fences one decision. Re-publishing after a slow queue must not
// invalidate the original delivery. schedule, rejection and exhaustion rotate it.
export async function lease(capacity=false){
  const {rows}=await pool.query<RegionalLease>(`
    WITH promoted AS (
      -- Bound extra work per coalesced release. Never cut short an active
      -- lease, offer deadline, or retry backoff after a failed job.
      SELECT j.order_id FROM dispatch_jobs j JOIN order_outbox e ON e.order_id=j.order_id
      WHERE $1::boolean AND (j.last_full_at IS NOT NULL OR j.last_incompatible_at IS NOT NULL)
        AND j.lease_id IS NULL
        AND j.lease_until<=now() AND j.failures=0 AND j.due_at>now()
      ORDER BY e.created_at,j.order_id LIMIT 8 FOR UPDATE OF j SKIP LOCKED
    ), chosen AS (
      SELECT j.order_id,e.created_at AS ready_at,j.due_at
      FROM dispatch_jobs j JOIN order_outbox e ON e.order_id=j.order_id
      WHERE j.lease_until<=now() AND (j.due_at<=now() OR
        j.order_id IN (SELECT order_id FROM promoted))
      -- Prefer older READY orders. Promote overdue work so repeated retries
      -- in an empty region cannot starve another region or pending checks.
      ORDER BY CASE WHEN j.due_at<=now()-interval '1 second' THEN j.due_at END NULLS LAST,
        e.created_at,j.order_id LIMIT 64 FOR UPDATE OF j SKIP LOCKED
    ), claimed AS (
    UPDATE dispatch_jobs j SET due_at=least(j.due_at,now()),
      lease_until=now()+interval '5 seconds',lease_id=COALESCE(j.lease_id,gen_random_uuid())
    FROM chosen WHERE chosen.order_id=j.order_id RETURNING j.order_id,j.lease_id,chosen.ready_at,chosen.due_at,
      j.last_incompatible_at,j.last_empty_at,j.last_full_at)
    -- UPDATE RETURNING alone makes no guarantee about queue order.
    SELECT c.order_id,c.lease_id,d.shop_lat lat,d.shop_lng lng,
      extract(epoch FROM now()-c.ready_at)::float8*1000 AS age_ms,
      coalesce(c.last_incompatible_at>=now()-interval '5 seconds',false) AS route_blocked,
      greatest(c.last_empty_at,c.last_full_at,c.last_incompatible_at) IS NOT NULL AS retried
    FROM claimed c JOIN details d ON d.id=c.order_id
    ORDER BY CASE WHEN c.due_at<=now()-interval '1 second' THEN c.due_at END NULLS LAST,
      c.ready_at,c.order_id`,[capacity])
  return rows
}

// Ages include READY orders still awaiting outbox relay. Only recent, positive
// evidence is counted as an empty fleet or a fully booked nearby fleet.
export async function dispatchMetrics(){
  const {rows}=await pool.query(`
    WITH backlog AS (
      SELECT greatest(0,extract(epoch FROM now()-e.created_at)) AS age,
        f.id IS NOT NULL AS pending,j.last_empty_at,j.last_full_at,j.last_incompatible_at
      FROM orders o JOIN order_outbox e ON e.order_id=o.id
      LEFT JOIN dispatch_jobs j ON j.order_id=o.id
      LEFT JOIN offers f ON f.order_id=o.id AND f.state='PENDING' AND f.expires_at>now()
      WHERE o.status='READY' AND o.paid AND o.rider_id IS NULL
    )
    SELECT count(*)::int AS unassigned_ready,
      count(*) FILTER (WHERE pending)::int AS pending_offers,
      coalesce(max(age),0)::float8 AS oldest_ready_seconds,
      count(*) FILTER (WHERE NOT pending AND age>=5)::int AS waiting_over_5s,
      count(*) FILTER (WHERE NOT pending AND age>=30)::int AS waiting_over_30s,
      count(*) FILTER (WHERE NOT pending AND last_empty_at>=now()-interval '5 seconds')::int AS no_nearby_riders,
      count(*) FILTER (WHERE NOT pending AND last_full_at>=now()-interval '5 seconds')::int AS capacity_blocked,
      count(*) FILTER (WHERE NOT pending AND last_incompatible_at>=now()-interval '5 seconds')::int AS route_incompatible
    FROM backlog`)
  return rows[0]
}

export async function exhausted(job:DispatchJob){
  // If this write fails, the original five-second lease still expires.
  await pool.query(`UPDATE dispatch_jobs SET lease_id=NULL,lease_until='-infinity',
    due_at=clock_timestamp()+least(30,2^least(5,failures))*interval '1 second',
    failures=least(failures+1,30) WHERE order_id=$1 AND lease_id=$2`,
    [job.order_id,job.lease_id])
}

async function schedule(c:Client,id:string,offer?:string,searched?:string[],incompatible:string[]=[]){
  // Recheck a pending rider every two seconds without extending the deadline.
  // A skipped lock, stale fix or lost insert race is inconclusive. Label a
  // route mismatch only if every currently free candidate actually failed it.
  await c.query(`WITH free AS (
      SELECT s.rider_id FROM rider_slots s WHERE s.rider_id=ANY($3::uuid[]) AND NOT EXISTS (
        SELECT 1 FROM offers b WHERE b.rider_id=s.rider_id AND b.slot=s.slot
        AND b.state IN ('PENDING','ACCEPTED'))
    )
    UPDATE dispatch_jobs SET lease_id=NULL,lease_until='-infinity',failures=0,
    last_empty_at=CASE WHEN cardinality($3::uuid[])=0 THEN clock_timestamp() END,
    last_full_at=CASE WHEN cardinality($3::uuid[])>0 AND NOT EXISTS (SELECT FROM free)
      THEN clock_timestamp() END,
    last_incompatible_at=CASE WHEN cardinality($4::uuid[])>0 AND
      (SELECT bool_and(rider_id=ANY($4::uuid[])) FROM free) THEN clock_timestamp() END,
    due_at=CASE WHEN $2::uuid IS NULL THEN clock_timestamp()+(0.5+random()*0.2)*interval '1 second'
      ELSE least(clock_timestamp()+interval '2 seconds',(SELECT expires_at FROM offers WHERE id=$2))
      END WHERE order_id=$1`,[id,offer??null,searched??null,incompatible])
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

type Boundary={radius_km:number|null}
function within(origin:Point,point:Point|null,offer:Boundary){
  return !!point&&offer.radius_km!==null&&distance(origin,point)<=Math.min(maxRadius,offer.radius_km)
}

async function reserve(c:Client,order:Order,candidates:string[],radius:number,incompatible:string[]){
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
    const inRange=current&&distance(shop(order),current)<=radius
    if(!current||!inRange||!await compatible(c,slot.rider_id,current,order)){
      if(inRange)incompatible.push(slot.rider_id)
      await c.query('ROLLBACK TO SAVEPOINT candidate')
      candidates=candidates.filter(r=>r!==slot.rider_id)
      continue
    }
    // A stale discovery snapshot cannot bypass either partial unique index.
    const booked=await c.query<{id:string}>(`INSERT INTO offers(order_id,rider_id,slot,radius_km)
      SELECT id,$2,$3,$4 FROM orders WHERE id=$1 AND status='READY' AND paid AND rider_id IS NULL
      ON CONFLICT DO NOTHING RETURNING id`,[id,slot.rider_id,slot.slot,radius])
    return booked.rows[0]?.id
  }
}

export async function dispatch({order_id:id,lease_id:token,radius}:DispatchJob){
  if(!id||!token)return
  ensure(Number.isFinite(radius)&&radius>0,500,'Invalid job radius')
  // An older queued job must respect a lowered ceiling or disabled surge.
  radius=Math.min(radius,maxRadius)
  const snapshot=await pool.query<Boundary & {rider_id:string|null,live:boolean,lat:number,lng:number}>(`
    SELECT f.rider_id,f.radius_km,f.expires_at>clock_timestamp() live,d.shop_lat lat,d.shop_lng lng
    FROM dispatch_jobs j JOIN details d ON d.id=j.order_id
    LEFT JOIN offers f ON f.order_id=d.id AND f.state='PENDING'
    WHERE j.order_id=$1 AND j.lease_id=$2 AND j.due_at<=clock_timestamp()`,[id,token])
  const before=snapshot.rows[0]
  if(!before)return
  // Do the potentially large GEO search outside the SQL lock interval.
  const watching=before.live&&before.rider_id&&within(before,await fix(before.rider_id),before)
  const candidates=watching?[]:await nearby(before,radius)
  const released=await tx(async c=>{
    const order=await getOrder(id,c)
    const owned=await c.query(`SELECT 1 FROM dispatch_jobs WHERE order_id=$1
      AND lease_id=$2 AND due_at<=clock_timestamp() FOR UPDATE`,[id,token])
    if(!owned.rowCount)return
    if(order.status!=='READY'||order.rider_id||!order.paid){
      await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1',[id])
      return
    }
    const pending=await c.query<Boundary & {id:string,rider_id:string,live:boolean}>(`
      SELECT id,rider_id,radius_km,expires_at>clock_timestamp() AS live FROM offers
      WHERE order_id=$1 AND state='PENDING' FOR UPDATE`,[id])
    const prev=pending.rows[0]
    if(prev){
      const current=prev.live?await fix(prev.rider_id):null
      if(within(shop(order),current,prev))return schedule(c,id,prev.id)
      await c.query("UPDATE offers SET state=$2 WHERE id=$1 AND state='PENDING'",
        [prev.id,current?'CANCELLED':'EXPIRED'])
      // The rider moved between discovery and the locked check.
      if(watching){await wake(c,id);return true}
    }
    const incompatible:string[]=[]
    const offer=await reserve(c,order,candidates,radius,incompatible)
    await schedule(c,id,offer,offer?undefined:candidates,offer?[]:incompatible)
    return !!prev
  })
  if(released)signal('capacity')
}

export async function inbox(rider:string){
  const current=await fix(rider)
  if(!current)return {offers:[]}
  const {rows}=await pool.query<Boundary & Point & {offer_id:string,order_id:string}>(`
    SELECT f.id offer_id,f.order_id,f.radius_km,o.shop_lat lat,o.shop_lng lng
    FROM offers f JOIN details o ON o.id=f.order_id
    WHERE f.rider_id=$1 AND f.state='PENDING' AND f.expires_at>clock_timestamp()
      AND o.status='READY' AND o.rider_id IS NULL AND o.paid ORDER BY f.expires_at,f.id`,[rider])
  return {offers:rows.filter(o=>within(o,current,o)).map(({offer_id,order_id})=>({offer_id,order_id}))}
}

async function wake(c:Client,id:string){
  const result=await c.query(`UPDATE dispatch_jobs SET lease_id=NULL,lease_until='-infinity',
    due_at=clock_timestamp(),failures=0 WHERE order_id=$1`,[id])
  ensure(result.rowCount,409,'Offer closed')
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
      const held=await c.query<Boundary>(`SELECT radius_km FROM offers WHERE id=$1 AND order_id=$2
        AND rider_id=$3 AND state='PENDING' FOR UPDATE`,[offer,id,rider])
      ensure(held.rowCount,409,'Offer closed')
      await c.query('SELECT id FROM actors WHERE id=$1 FOR NO KEY UPDATE',[rider])
      const current=await fix(rider)
      ensure(current,409,'Rider offline')
      if(!within(shop(o),current,held.rows[0])||!await compatible(c,rider,current,o)){
        // Movement or a pickup can change the route while the offer is pending.
        const revoked=await c.query(`UPDATE offers SET state='CANCELLED'
          WHERE id=$1 AND state='PENDING' AND expires_at>clock_timestamp()`,[offer])
        ensure(revoked.rowCount,409,'Offer expired')
        await wake(c,id)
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
    if(!result)signal('capacity')
    ensure(result,409,'Route changed, offer withdrawn')
    return result
  }catch(err){
    if((err as {code?:string}).code==='P3001')ensure(false,409,'Offer expired')
    throw err
  }
}


export async function reject(rider:string,offer:string){
  const result=await tx(async c=>{
    const item=await c.query<{order_id:string}>(
      'SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2',[offer,rider])
    ensure(item.rowCount,404,'Offer not found')
    const id=item.rows[0].order_id
    const o=await getOrder(id,c)
    ensure(o.status==='READY'&&!o.rider_id,409,'Order unavailable')
    await wake(c,id)
    const changed=await c.query(`UPDATE offers SET state='CANCELLED'
      WHERE id=$1 AND rider_id=$2 AND state='PENDING' AND expires_at>clock_timestamp()`,[offer,rider])
    ensure(changed.rowCount,409,'Offer closed')
    return {offer_id:offer,order_id:id,rejected:true}
  })
  signal('capacity')
  return result
}

