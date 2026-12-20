import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

export const db = new DatabaseSync(process.env.DB_PATH || 'tomato.db')
db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS actors(
 id TEXT PRIMARY KEY, role TEXT, lat REAL, lng REAL, capacity INTEGER, seen INTEGER DEFAULT 0,
 band INTEGER GENERATED ALWAYS AS (CAST((lat+90)*20 AS INTEGER)) STORED);
CREATE INDEX IF NOT EXISTS geo ON actors(band,lng) WHERE role='rider';
CREATE TABLE IF NOT EXISTS orders(
 id TEXT PRIMARY KEY, customer_id TEXT REFERENCES actors, restaurant_id TEXT REFERENCES actors,
 rider_id TEXT REFERENCES actors, total INTEGER, lat REAL, lng REAL, status TEXT, paid INTEGER DEFAULT 0,
 created INTEGER, changed INTEGER, idem TEXT, UNIQUE(customer_id,idem));
CREATE INDEX IF NOT EXISTS loads ON orders(rider_id,status);
CREATE INDEX IF NOT EXISTS states ON orders(status);
CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY, order_id TEXT UNIQUE REFERENCES orders);
CREATE TABLE IF NOT EXISTS jobs(order_id TEXT PRIMARY KEY REFERENCES orders,due INTEGER);
CREATE INDEX IF NOT EXISTS schedule ON jobs(due);
CREATE TABLE IF NOT EXISTS offers(
 id TEXT PRIMARY KEY, order_id TEXT REFERENCES orders, rider_id TEXT REFERENCES actors,
 expires INTEGER, state TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON offers(order_id) WHERE state='pending';
CREATE UNIQUE INDEX IF NOT EXISTS one_winner ON offers(order_id) WHERE state='accepted';
CREATE INDEX IF NOT EXISTS rider_inbox ON offers(rider_id,state,expires);
CREATE INDEX IF NOT EXISTS attempts ON offers(order_id,rider_id,expires);`)

const statements = new Map()
function sql(query) {
  if (!statements.has(query)) statements.set(query,db.prepare(query))
  return statements.get(query)
}
export const one = (q,...args) => sql(q).get(...args)
export const all = (q,...args) => sql(q).all(...args)
export const run = (q,...args) => sql(q).run(...args)
export const actor = id => one('SELECT * FROM actors WHERE id=?',id)
export const order = id => one('SELECT * FROM orders WHERE id=?',id)
export const uuid = randomUUID
export function check(ok,status,message) {
  if (!ok) throw Object.assign(new Error(message),{status})
}
// No asynchronous gaps inside a write transaction. Acquire the writer lock before reading.
export function atomic(fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}
const rad = Math.PI/180
export function km(a,b) {
  const h = Math.sin((a.lat-b.lat)*rad/2)**2 +
    Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin((a.lng-b.lng)*rad/2)**2
  return 12742*Math.asin(Math.sqrt(Math.min(1,h)))
}
// For two orders enumerate every feasible pickup/drop sequence. Larger loads
// use a nearest feasible stop at each step to keep work bounded.
export function routePlan(id) {
  const rider=actor(id)
  const active=all("SELECT * FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')",id)
  const pending=active.map(o=>({
    order_id:o.id, pickup:o.status==='READY'?actor(o.restaurant_id):null, drop:o
  }))
  let best={distance_km:Infinity,stops:[]}
  function visit(pos,left,dist,secs,stops){
    if(dist>=best.distance_km) return
    if(!left.length){
      best={distance_km:dist,stops}
      return
    }
    const choices=left.map(job=>({job,d:km(pos,job.pickup||job.drop)})).sort((a,b)=>a.d-b.d)
    for(const {job,d} of choices){
      const {lat,lng}=job.pickup||job.drop
      const eta=secs+Math.ceil(d*225)+(job.pickup?120:0)
      const stop={order_id:job.order_id,action:job.pickup?'PICKUP':'DROPOFF',lat,lng,eta_seconds:eta}
      const remaining=job.pickup?left.map(j=>j===job?{...j,pickup:null}:j):left.filter(j=>j!==job)
      visit(stop,remaining,dist+d,eta,[...stops,stop])
      if(active.length>2) break
    }
  }
  visit(rider,pending,0,0,[])
  return best
}
export function snapshot(o,now=Date.now()) {
  const {id,status,total,restaurant_id,customer_id,rider_id,created,changed,paid} = o
  const rider = rider_id && actor(rider_id)
  const active = !['CANCELLED','DELIVERED'].includes(status)
  const live = active && rider && rider.seen > now-60000
  const shop = actor(restaurant_id)
  const picked = status==='PICKED_UP'
  const distance = picked && live ? km(rider,o) : km(shop,o)+(live?km(rider,shop):0)
  const prep = status==='PLACED'?12:status==='ACCEPTED'?8:0
  const planned = live && routePlan(rider_id).stops.find(s=>s.order_id===id && s.action==='DROPOFF')
  const seconds = planned ? planned.eta_seconds : Math.ceil(distance*1.25*180) + (picked?0:120) + prep*60
  return {id,status,total,restaurant_id,customer_id,rider_id,paid:!!paid,
    created_at:new Date(created),updated_at:new Date(changed),
    delivery_location:{lat:o.lat,lng:o.lng},
    location:live?{lat:rider.lat,lng:rider.lng,at:new Date(rider.seen)}:null,
    eta_seconds:active?(rider && !live?null:seconds):status==='DELIVERED'?0:null}
}
