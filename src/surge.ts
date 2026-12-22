import {pool} from './db.js'
import {nearby,redis} from './geo.js'
import {features} from './features.js'
import {ensure,surgeRadius,searchRadius,type Point} from './domain.js'
import type {DispatchJob,RegionalLease} from './dispatch.js'

const normal=Number(process.env.RADIUS_KM??5)
export const maxRadius=features.surge?Number(process.env.SURGE_RADIUS_KM??Math.max(normal,8)):normal
ensure(normal>0&&maxRadius>=normal&&maxRadius<=100,500,'Invalid radius')

// A short shared hold survives demand dipping below the regional floor.
// Redis loss only drops the hint. Age and route evidence live in PostgreSQL.
const cell=(p:Point)=>Math.floor(p.lat*25)+','+Math.floor(p.lng*25)
const key=(id:string)=>'tomato:surge:'+id
type Region=Point & {demand:number,x:number,y:number,waiting:boolean}

async function expedite(region:Region){
  // Bring forward only unleased, unsuccessful searches. Do not disturb a
  // pending offer, an in-flight decision or a failure backoff.
  await pool.query(`WITH older AS (
    SELECT j.order_id FROM dispatch_jobs j
    JOIN orders o ON o.id=j.order_id JOIN actors a ON a.id=o.restaurant_id
    JOIN order_outbox e ON e.order_id=o.id
    WHERE floor(a.lat*25)=$1 AND floor(a.lng*25)=$2
      AND j.lease_id IS NULL AND j.lease_until<=now() AND j.failures=0
      AND j.due_at>now() AND greatest(j.last_full_at,j.last_empty_at,j.last_incompatible_at) IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM offers f WHERE f.order_id=j.order_id AND f.state='PENDING')
    ORDER BY e.created_at,j.order_id LIMIT 64 FOR UPDATE OF j SKIP LOCKED
  ) UPDATE dispatch_jobs j SET due_at=clock_timestamp() FROM older WHERE j.order_id=older.order_id`,
    [region.x,region.y])
}

export async function regionalJobs(jobs:RegionalLease[]):Promise<DispatchJob[]>{
  if(!jobs.length)return []
  const hot=new Set<string>(),waiting=new Set<string>()
  if(maxRadius>normal){
    const cells=[...new Set(jobs.map(cell))]
    const [held,{rows}]=await Promise.all([
      redis.mget(...cells.map(key)),
      pool.query<Region>(`
        SELECT floor(a.lat*25) x,floor(a.lng*25) y,avg(a.lat) lat,avg(a.lng) lng,count(*)::int demand,
          bool_or(greatest(j.last_empty_at,j.last_full_at,j.last_incompatible_at) IS NOT NULL) AS waiting
        FROM orders o JOIN actors a ON o.restaurant_id=a.id
        LEFT JOIN dispatch_jobs j ON j.order_id=o.id
        WHERE o.status='READY' AND o.paid AND o.rider_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.state='PENDING')
        GROUP BY 1,2`)
    ])
    cells.forEach((id,i)=>{if(held[i])hot.add(id)})
    const requested=new Set(cells)
    for(const region of rows){
      const id=region.x+','+region.y
      if(!requested.has(id))continue
      if(region.waiting)waiting.add(id)
      if(region.demand<features.minDemand)continue
      const ids=await nearby(region,normal)
      const free=ids.length?(await pool.query(`
        SELECT 1 FROM rider_slots s WHERE s.rider_id=ANY($1::uuid[])
          AND NOT EXISTS(SELECT 1 FROM offers f WHERE f.rider_id=s.rider_id
            AND f.slot=s.slot AND f.state IN ('PENDING','ACCEPTED'))
        LIMIT $2`,[ids,region.demand])).rowCount??0:0
      if(surgeRadius(region.demand,free,normal,maxRadius,features.minDemand,features.demandRatio)===maxRadius){
        await redis.set(key(id),'1','EX',5)
        if(!hot.has(id)&&region.waiting)await expedite(region)
        hot.add(id)
      }
    }
  }
  // Preserve the lease order. Expanded searches remain nearest-first.
  return jobs.map(j=>({order_id:j.order_id,lease_id:j.lease_id,
    radius:searchRadius(j,normal,maxRadius,hot.has(cell(j)),waiting.has(cell(j)))}))
}
