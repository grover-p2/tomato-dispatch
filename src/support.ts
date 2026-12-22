import {pool} from './db.js'
import {snapshot} from './tracking.js'
import {ensure,type User,type Order} from './domain.js'
import {redis} from './geo.js'
import {classify,reasons,type Evidence} from './delays.js'
import {chooseTool,type Tool} from './support-model.js'

type Milestone={event:string,occurred_at:string}
type RecordRow=Order & Omit<Evidence,'offline'> & {history:Milestone[]}
const evidence=`
  extract(epoch FROM now()-o.updated_at)::float8 AS age_seconds,
  EXISTS(SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.state='EXPIRED'
         AND f.expired_at>=f.expires_at) AS timed_out,
  EXISTS(SELECT 1 FROM dispatch_jobs j WHERE j.order_id=o.id
         AND j.last_empty_at>=now()-interval '5 seconds') AS empty_search,
  EXISTS(SELECT 1 FROM dispatch_jobs j WHERE j.order_id=o.id
         AND j.last_full_at>=now()-interval '5 seconds') AS no_capacity,
  EXISTS(SELECT 1 FROM dispatch_jobs j WHERE j.order_id=o.id
         AND j.last_incompatible_at>=now()-interval '5 seconds') AS route_blocked`

async function offline(ids:string[]){
  const result=new Set<string>()
  if(!ids.length)return result
  // A missing fix alone could mean a Redis flush. Require positive last-seen evidence.
  try{
    const values=await redis.mget(...ids.flatMap(id=>['fix:'+id,'last-ping:'+id]))
    ids.forEach((id,i)=>{
      const seen=Number(values[i*2+1])
      if(!values[i*2]&&seen>0&&Date.now()-seen>=60000)result.add(id)
    })
  }catch{ /* Presence unknown. Other evidence remains usable. */ }
  return result
}

async function ownedTools(user:User,id:string){
  ensure(user.role==='CUSTOMER',403,'Customer required')
  const {rows}=await pool.query<RecordRow>(`SELECT o.id,o.customer_id,o.restaurant_id,o.status,o.paid,
      o.total,o.lat,o.lng,o.shop_lat,o.shop_lng,o.rider_id,o.created_at,o.updated_at,${evidence},
      COALESCE((SELECT json_agg(json_build_object('event',h.event,'occurred_at',h.occurred_at)
        ORDER BY h.occurred_at) FROM order_history h WHERE h.order_id=o.id),'[]'::json) history
      FROM details o WHERE o.id=$1 AND o.customer_id=$2`,[id,user.sub])
  const row=rows[0]
  ensure(row,403,'Order access denied')
  const [view,silent]=await Promise.all([snapshot(row),offline(row.rider_id?[row.rider_id]:[])])
  // Each closure reads the same scoped record. There is no model-controlled lookup.
  function check(){
    ensure(user.role==='CUSTOMER'&&row.customer_id===user.sub&&row.id===id.toLowerCase(),403,'Order access denied')
  }
  return {
    get_order_details(){
      check()
      return {status:row.status,paid:row.paid,assigned:!!row.rider_id}
    },
    get_order_timeline(){check();return row.history},
    get_rider_location(){check();return view.location},
    get_order_eta(){check();return view.eta_seconds},
    classify_delay_reason(){
      check()
      return classify({...row,offline:!!row.rider_id&&!view.location&&silent.has(row.rider_id)})
    }
  }
}
export async function ask(user:User,id:string,q:string){
  ensure(user.role==='CUSTOMER',403,'Customer required')
  // Deny access before contacting a third party. Never hold a DB connection while waiting.
  const access=await pool.query('SELECT 1 FROM orders WHERE id=$1 AND customer_id=$2',[id,user.sub])
  ensure(access.rowCount,403,'Order access denied')
  const {tool,mode}=await chooseTool(q)
  const tools=await ownedTools(user,id)
  const calls:Tool[]=[]
  function run<K extends Tool>(name:K):ReturnType<typeof tools[K]>{
    calls.push(name)
    return tools[name]() as ReturnType<typeof tools[K]>
  }
  const details=run('get_order_details')
  const {status,assigned}=details
  const closed=status==='CANCELLED'||status==='DELIVERED'
  const reason=run('classify_delay_reason')
  const eta=run('get_order_eta')
  const parts=['Order status is '+status+'.']
  let intent='track'
  if(tool==='get_order_timeline'){
    intent='pickup'
    const timeline=run(tool)
    const pickup=timeline.find(x=>x.event==='PICKED_UP')
    if(pickup)parts.push('Yes, pickup was recorded at '+new Date(pickup.occurred_at).toISOString()+'.')
    else if(status==='PICKED_UP'||status==='DELIVERED')parts.push('Yes, the order was picked up. The pickup time is unavailable.')
    else if(status==='CANCELLED')parts.push('The order was cancelled. There is no recorded pickup.')
    else parts.push('Pickup has not been confirmed.')
  }else if(tool==='classify_delay_reason'){
    intent='delay'
    parts.push(reasons[reason])
  }else if(tool==='get_rider_location'){
    const point=run(tool)
    if(point)parts.push('Latest rider coordinates are '+point.lat.toFixed(5)+', '+point.lng.toFixed(5)+'.')
    else parts.push(closed?'Live tracking has ended.':assigned?'A fresh rider location is unavailable.':'No rider is assigned yet.')
  }else if(tool==='get_order_eta')intent='eta'
  else if(!closed&&!details.paid)parts.push(reasons.PAYMENT_PENDING)

  if(!closed){
    if(status==='READY'&&!assigned)
      parts.push("Your food is ready. We're looking for a delivery partner. The arrival estimate will update once a rider is assigned and shares a fresh location.")
    else if(eta===null)parts.push('An arrival estimate is unavailable.')
    else if(eta<60)parts.push('Estimated arrival is under one minute away.')
    else parts.push('Estimated arrival in about '+Math.ceil(eta/60)+' min.')
  }
  return {order_id:id,status,intent,delay_reason:reason,eta_seconds:eta,mode,
    selected_tool:tool,tool_calls:calls,answer:parts.join(' ')}
}
export async function ops(){
  const {rows}=await pool.query<Omit<Evidence,'offline'> & {id:string}>(`
    SELECT o.id,o.status,o.paid,o.rider_id,${evidence} FROM orders o
    WHERE o.status NOT IN ('CANCELLED','DELIVERED') ORDER BY o.updated_at LIMIT 500`)
  const silent=await offline([...new Set(rows.flatMap(o=>o.rider_id?[o.rider_id]:[]))])
  return {orders:rows.map(o=>({order_id:o.id,status:o.status,
    delay_reason:classify({...o,offline:!!o.rider_id&&silent.has(o.rider_id)})}))}
}
