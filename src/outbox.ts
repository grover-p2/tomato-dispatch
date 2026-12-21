import {pool} from './db.js'

// One statement is one transaction. A crash cannot acknowledge the event without
// also persisting the schedule. Lock the order to serialize against cancellation.
export async function relayReady(){
  await pool.query(`
    WITH batch AS MATERIALIZED (
      SELECT e.id,e.order_id,o.status,o.rider_id
      FROM order_outbox e JOIN orders o ON o.id=e.order_id
      WHERE e.processed_at IS NULL AND e.event_type='order.ready'
      ORDER BY e.created_at LIMIT 64 FOR UPDATE OF e,o SKIP LOCKED
    ), scheduled AS (
      INSERT INTO dispatch_jobs(order_id)
      SELECT order_id FROM batch WHERE status='READY' AND rider_id IS NULL
      ON CONFLICT(order_id) DO NOTHING
    )
    UPDATE order_outbox e SET processed_at=clock_timestamp()
    FROM batch b WHERE e.id=b.id`)
}

