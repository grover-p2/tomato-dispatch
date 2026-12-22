import {signal} from './signals.js'
import {getOrder,tx,type Client} from './db.js'
import {ensure,transition,type User,type Point,type State} from './domain.js'

export type Create={restaurant_id:string,total:number,delivery_location?:Point}

async function existing(c:Client,customer:string,key:string,body:Create){
  const {rows}=await c.query<{id:string,matches:boolean}>(`
    SELECT id, COALESCE(request_body=$3::jsonb,
      restaurant_id=$4 AND total=$5 AND lat=COALESCE($6::float8,a_lat)
        AND lng=COALESCE($7::float8,a_lng)) AS matches
    FROM orders CROSS JOIN (
      SELECT lat AS a_lat,lng AS a_lng FROM actors WHERE id=$1
    ) AS origin
    WHERE customer_id=$1 AND idem=$2`,
    [customer,key,JSON.stringify(body),body.restaurant_id,body.total,
      body.delivery_location?.lat,body.delivery_location?.lng])
  if(!rows[0])return null
  ensure(rows[0].matches,409,'Idempotency key used with different payload')
  return {order:await getOrder(rows[0].id,c),created:false}
}

export async function create(u:User,key:string,b:Create){
  ensure(u.role==='CUSTOMER',403,'Customer required')
  ensure(key.trim(),400,'Empty Idempotency-Key')
  return tx(async c=>{
    const replay=await existing(c,u.sub,key,b)
    if(replay)return replay
    const {rows}=await c.query<Point>(`SELECT a.lat,a.lng FROM actors a JOIN actors r ON r.id=$2
      WHERE a.id=$1 AND a.role='customer' AND r.role='restaurant'`,[u.sub,b.restaurant_id])
    ensure(rows.length,404,'Unknown actor')
    const p=b.delivery_location??rows[0]
    const added=await c.query<{id:string}>(`
      INSERT INTO orders(customer_id,restaurant_id,total,lat,lng,idem,request_body)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
      ON CONFLICT(customer_id,idem) DO NOTHING RETURNING id`,
      [u.sub,b.restaurant_id,b.total,p.lat,p.lng,key,JSON.stringify(b)])
    if(added.rows[0])return {order:await getOrder(added.rows[0].id,c),created:true}
    // The unique index waited for the winning transaction. A new READ COMMITTED
    // statement sees its row even when the INSERT snapshot could not.
    const winner=await existing(c,u.sub,key,b)
    ensure(winner,503,'Retry order creation')
    return winner
  })
}
export async function change(u:User,id:string,to:State){
  const result=await tx(async c=>{
    const o=await getOrder(id,c)
    transition(o,u,to)
    if(o.rider_id)await c.query('SELECT id FROM actors WHERE id=$1 FOR NO KEY UPDATE',[o.rider_id])
    await c.query('UPDATE orders SET status=$2,updated_at=clock_timestamp() WHERE id=$1',[id,to])
    let released=false
    if(to==='CANCELLED'||to==='DELIVERED'){
      await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1',[id])
      const freed=await c.query(`UPDATE offers SET state=$2 WHERE order_id=$1 AND state IN ('PENDING','ACCEPTED')`,
        [id,to==='DELIVERED'?'COMPLETED':'CANCELLED'])
      released=freed.rowCount===1
    }
    return {order:await getOrder(id,c),released}
  })
  if(to==='READY')signal('ready')
  if(result.released)signal('capacity')
  return result.order
}



