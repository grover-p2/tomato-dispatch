-- Run only on a disposable CI database after the 300-order simulation.
DO $$
BEGIN
 IF EXISTS (
   SELECT 1 FROM orders o LEFT JOIN order_outbox e ON e.order_id=o.id
   WHERE o.status IN ('READY','PICKED_UP','DELIVERED') AND e.id IS NULL
 ) THEN RAISE EXCEPTION 'Missing ready event'; END IF;
 IF EXISTS (
   SELECT 1 FROM order_outbox e JOIN orders o ON o.id=e.order_id
   WHERE o.status IN ('PLACED','ACCEPTED') OR
     (o.status='DELIVERED' AND e.processed_at IS NULL)
 ) THEN RAISE EXCEPTION 'Inconsistent outbox lifecycle'; END IF;
 IF EXISTS (
   SELECT 1 FROM orders o JOIN dispatch_jobs j ON j.order_id=o.id
   WHERE o.status<>'READY' OR o.rider_id IS NOT NULL
 ) THEN RAISE EXCEPTION 'Dispatch still scheduled after close or acceptance'; END IF;
 IF EXISTS (
   SELECT order_id FROM offers WHERE state IN ('ACCEPTED','COMPLETED')
   GROUP BY order_id HAVING count(*)>1
 ) THEN RAISE EXCEPTION 'Multiple winners'; END IF;
 IF EXISTS (
   SELECT a.id FROM actors a JOIN offers f ON a.id=f.rider_id
   WHERE f.state IN ('PENDING','ACCEPTED')
   GROUP BY a.id HAVING count(*) > max(a.capacity)
 ) THEN RAISE EXCEPTION 'Rider overbooked'; END IF;
 IF EXISTS (
   SELECT 1 FROM orders o WHERE o.rider_id IS NOT NULL
     AND o.status <> 'CANCELLED' AND NOT EXISTS (
       SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.rider_id=o.rider_id
       AND f.state=CASE WHEN o.status='DELIVERED' THEN 'COMPLETED' ELSE 'ACCEPTED' END)
 ) THEN RAISE EXCEPTION 'Assignment inconsistent'; END IF;
 IF EXISTS (
   SELECT 1 FROM orders o WHERE o.paid AND NOT EXISTS (
      SELECT 1 FROM payments p WHERE p.order_id=o.id AND p.amount=o.total)
 ) THEN RAISE EXCEPTION 'Unmatched payment'; END IF;
 IF (SELECT count(*) FROM orders WHERE status='DELIVERED')<300
 THEN RAISE EXCEPTION 'Missing deliveries'; END IF;
END $$;
SELECT status,count(*) FROM orders GROUP BY status;


