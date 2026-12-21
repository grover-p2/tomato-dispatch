import {pool} from './db.js'
import {nearby} from './geo.js'
import {features} from './features.js'
import {ensure,surgeRadius,type Point} from './domain.js'
import type {DispatchJob,RegionalLease} from './dispatch.js'

const normal=Number(process.env.RADIUS_KM??5)
const expanded=features.surge?Number(process.env.SURGE_RADIUS_KM??Math.max(normal,8)):normal
ensure(normal>0&&expanded>=normal&&expanded<=100,500,'Invalid radius')

// 0.04 degree cells group nearby restaurants. Count unsatisfied orders across
// all leases, including jobs owned by other workers. Reservations consume supply.
const cell=(p:Point)=>Math.floor(p.lat*25)+','+Math.floor(p.lng*25)
type Region=Point & {demand:number}
export async function regionalJobs(jobs:RegionalLease[]):Promise<DispatchJob[]>{
  const radii=new Map<string,number>()
  if(features.surge&&expanded>normal){
    const {rows}=await pool.query<Region & {x:number,y:number}>(`
      SELECT floor(a.lat*25) x,floor(a.lng*25) y,avg(a.lat) lat,avg(a.lng) lng,count(*)::int demand
      FROM orders o JOIN actors a ON o.restaurant_id=a.id
      WHERE o.status='READY' AND o.paid AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.state='PENDING')
      GROUP BY 1,2 HAVING count(*) >= $1`,[features.minDemand])
    const requested=new Set(jobs.map(cell))
    const regions=rows.filter(r=>requested.has(r.x+','+r.y))
    for(const region of regions){
      const ids=await nearby(region,normal)
      // Stop counting once supply already rules out surge.
      const free=ids.length?(await pool.query(`
        SELECT 1 FROM rider_slots s WHERE s.rider_id=ANY($1::uuid[])
          AND NOT EXISTS(SELECT 1 FROM offers f WHERE f.rider_id=s.rider_id
            AND f.slot=s.slot AND f.state IN ('PENDING','ACCEPTED'))
        LIMIT $2`,[ids,region.demand])).rowCount??0:0
      radii.set(region.x+','+region.y,surgeRadius(region.demand,free,normal,expanded,
        features.minDemand,features.demandRatio))
    }
  }
  // Only the search boundary changes. GEO order, revalidation and SQL locks stay identical.
  return jobs.map(j=>({order_id:j.order_id,lease_id:j.lease_id,radius:radii.get(cell(j))??normal}))
}
