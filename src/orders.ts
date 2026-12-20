import {createHmac,timingSafeEqual} from 'node:crypto'
import {env,getOrder,tx} from './db.js'
import {ensure,transition,type User,type Point,type State} from './domain.js'
export type Create={restaurant_id:string,total:number,delivery_location?:Point}
export async function create(u:User,key:string,b:Create){
  ensure(u.role==='customer',403,'Customer required')
  ensure(key.trim(),400,'Empty Idempotency-Key')
  return tx(async c=>{
    const {rows}=await c.query(`SELECT a.lat,a.lng FROM actors a JOIN actors r ON r.id=$2
      WHERE a.id=$1 AND a.role='customer' AND r.role='restaurant'`,[u.sub,b.restaurant_id])
    ensure(rows.length,404,'Unknown actor')
    const p=b.delivery_location??rows[0]
    const added=await c.query(`INSERT INTO orders(customer_id,restaurant_id,total,lat,lng,idem)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(customer_id,idem) DO NOTHING RETURNING id`,
      [u.sub,b.restaurant_id,b.total,p.lat,p.lng,key])
    const id=added.rows[0]?.id??(await c.query(
      'SELECT id FROM orders WHERE customer_id=$1 AND idem=$2',[u.sub,key])).rows[0].id
    const o=await getOrder(id,c)
    ensure(o.total===b.total&&o.restaurant_id===b.restaurant_id&&o.lat===p.lat&&o.lng===p.lng,
      409,'Idempotency key used with different payload')
    return {order:o,created:!!added.rowCount}
  })
}
export async function change(u:User,id:string,to:State){
  return tx(async c=>{
    const o=await getOrder(id,c)
    transition(o,u,to)
    await c.query('UPDATE orders SET status=$2,updated_at=clock_timestamp() WHERE id=$1',[id,to])
    if(to==='READY')await c.query('INSERT INTO dispatch_jobs(order_id) VALUES($1)',[id])
    if(to==='CANCELLED'||to==='DELIVERED'){
      await c.query(`UPDATE offers SET state=$2 WHERE order_id=$1 AND state IN ('PENDING','ACCEPTED')`,
        [id,to==='DELIVERED'?'COMPLETED':'CANCELLED'])
      await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1',[id])
    }
    return getOrder(id,c)
  })
}
export type Event={id:string,type:'payment.succeeded',data:{order_id:string,amount:number}}
export function verify(raw:Buffer,header:string){
  const match=/^t=(\d{10}),\s*v1=([0-9a-f]{64})$/i.exec(header)
  ensure(match&&Math.abs(Date.now()/1000-Number(match[1]))<=300,401,'Stale or invalid signature')
  const mac=createHmac('sha256',env('WEBHOOK_SECRET')).update(match[1]+'.').update(raw).digest()
  ensure(timingSafeEqual(mac,Buffer.from(match[2],'hex')),401,'Invalid signature')
}
export async function payment(e:Event){
  return tx(async c=>{
    const o=await getOrder(e.data.order_id,c)
    ensure(!o.paid&&o.status==='PLACED',409,'Order already paid or closed')
    ensure(o.total===e.data.amount,422,'Amount mismatch')
    const inserted=await c.query(`INSERT INTO payments(event_id,order_id,amount) VALUES($1,$2,$3)
      ON CONFLICT DO NOTHING`,[e.id,o.id,o.total])
    ensure(inserted.rowCount,409,'Duplicate event')
    await c.query('UPDATE orders SET paid=true,updated_at=clock_timestamp() WHERE id=$1',[o.id])
    return getOrder(o.id,c)
  })
}