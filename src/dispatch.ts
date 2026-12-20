import {pool,tx,getOrder} from './db.js'
import {ensure,shop,distance} from './domain.js'
import {nearby,fix} from './geo.js'

// A lease covers the gap between committing a schedule and publishing to Redis.
export async function lease(){
  const {rows}=await pool.query<{order_id:string}>(`
    WITH chosen AS (
      SELECT order_id FROM dispatch_jobs WHERE due_at<=now() AND lease_until<=now()
      ORDER BY due_at LIMIT 64 FOR UPDATE SKIP LOCKED
    )
    UPDATE dispatch_jobs j SET lease_until=now()+interval '5 seconds'
    FROM chosen WHERE chosen.order_id=j.order_id RETURNING j.order_id`)
  return rows
}
export async function dispatch(id:string,radius:number){
  // Do the network search outside the transaction. Recheck the chosen rider below.
  const candidates=await nearby(shop(await getOrder(id)),radius)
  await tx(async c=>{
    const o=await getOrder(id,c)
    if(o.status!=='READY'||o.rider_id||!o.paid)return
    const due=await c.query('SELECT 1 FROM dispatch_jobs WHERE order_id=$1 AND due_at<=clock_timestamp()',[id])
    if(!due.rowCount)return
    await c.query(`UPDATE offers SET state='EXPIRED' WHERE order_id=$1
      AND state='PENDING' AND expires_at<=clock_timestamp()`,[id])
    const {rows}=await c.query<{rider_id:string,slot:number}>(`
      SELECT s.rider_id,s.slot
      FROM unnest($1::uuid[]) WITH ORDINALITY AS rank(id,pos)
      JOIN rider_slots s ON s.rider_id=rank.id
      LEFT JOIN (SELECT rider_id,max(expires_at) last_try FROM offers
                 WHERE order_id=$2 GROUP BY rider_id) history ON history.rider_id=s.rider_id
      WHERE NOT EXISTS (SELECT 1 FROM offers b WHERE b.rider_id=s.rider_id
        AND b.slot=s.slot AND b.state IN ('PENDING','ACCEPTED'))
      ORDER BY history.last_try ASC NULLS FIRST,rank.pos,s.slot
      LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,[candidates,id])
    const slot=rows[0]
    const current=slot&&await fix(slot.rider_id)
    if(current&&distance(shop(o),current)<=radius+0.001){
      // Another transaction can commit between the statement snapshot and slot lock.
      const booked=await c.query(`INSERT INTO offers(order_id,rider_id,slot)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`,[id,slot.rider_id,slot.slot])
      if(booked.rowCount){
        await c.query(`UPDATE dispatch_jobs SET due_at=(SELECT expires_at FROM offers WHERE id=$2),
          lease_until='-infinity' WHERE order_id=$1`,[id,booked.rows[0].id])
        return
      }
    }
    await c.query(`UPDATE dispatch_jobs SET due_at=clock_timestamp()+interval '600 milliseconds',
      lease_until='-infinity' WHERE order_id=$1`,[id])
  })
}
export async function accept(rider:string,offer:string){
  const item=await pool.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2',[offer,rider])
  ensure(item.rowCount,404,'Offer not found')
  const id=item.rows[0].order_id
  return tx(async c=>{
    const o=await getOrder(id,c)
    ensure(o.status==='READY'&&!o.rider_id&&o.paid,409,'Order unavailable')
    ensure(await fix(rider),409,'Rider offline')
    const won=await c.query(`UPDATE offers SET state='ACCEPTED' WHERE id=$1 AND rider_id=$2
      AND state='PENDING' AND expires_at>clock_timestamp()`,[offer,rider])
    ensure(won.rowCount,409,'Offer expired or closed')
    await c.query('UPDATE orders SET rider_id=$2,updated_at=clock_timestamp() WHERE id=$1',[id,rider])
    await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1',[id])
    return getOrder(id,c)
  })
}