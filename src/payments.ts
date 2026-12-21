import {createHmac,timingSafeEqual} from 'node:crypto'
import {env,getOrder,tx} from './db.js'
import {ensure} from './domain.js'

export type Event={id:string,type:'payment.succeeded',data:{order_id:string,amount:number}}

export function verify(raw:Buffer,header:string){
  const match=/^t=(\d{10}),\s*v1=([0-9a-fA-F]{64})$/.exec(header)
  const now=Math.floor(Date.now()/1000)
  ensure(match&&Math.abs(now-Number(match[1]))<=300,401,'Stale or invalid signature')
  const mac=createHmac('sha256',env('WEBHOOK_SECRET'))
    .update(match[1]+'.','ascii').update(raw).digest()
  ensure(timingSafeEqual(mac,Buffer.from(match[2],'hex')),401,'Invalid signature')
}

export async function payment(e:Event){
  return tx(async c=>{
    const o=await getOrder(e.data.order_id,c)
    const previous=await c.query<{matches:boolean}>(`
      SELECT order_id=$2 AND amount=$3 AS matches FROM payments WHERE event_id=$1`,
      [e.id,o.id,e.data.amount])
    if(previous.rows[0]){
      ensure(previous.rows[0].matches,409,'Event ID reused with different data')
      return {order:o,duplicate:true}
    }
    ensure(!o.paid&&o.status==='PLACED',409,'Order already paid or closed')
    ensure(o.total===e.data.amount,422,'Amount mismatch')
    // Two different orders can race for the same global provider event ID.
    const inserted=await c.query(`INSERT INTO payments(event_id,order_id,amount) VALUES($1,$2,$3)
      ON CONFLICT DO NOTHING`,[e.id,o.id,o.total])
    ensure(inserted.rowCount,409,'Event or order already processed')
    await c.query('UPDATE orders SET paid=true,updated_at=clock_timestamp() WHERE id=$1',[o.id])
    return {order:await getOrder(o.id,c),duplicate:false}
  })
}

