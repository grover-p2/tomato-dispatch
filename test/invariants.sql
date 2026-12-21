-- Run only on a disposable CI database after the QA suite and both simulations.
DO $audit$
BEGIN
 IF EXISTS(SELECT FROM qa_load WHERE load NOT BETWEEN 0 AND capacity
    OR slot_load NOT BETWEEN 0 AND 1 OR order_load NOT BETWEEN 0 AND 1)
 THEN RAISE EXCEPTION 'Historical booking overlap or invalid capacity release'; END IF;
 IF EXISTS(SELECT order_id FROM qa_bookings WHERE state='ACCEPTED'
    GROUP BY order_id HAVING count(*)>1)
 THEN RAISE EXCEPTION 'Multiple historical assignments'; END IF;
 IF EXISTS(SELECT f.id FROM offers f LEFT JOIN qa_bookings b ON b.offer_id=f.id
    GROUP BY f.id HAVING count(*) FILTER (WHERE b.state='PENDING')<>1 OR
    sum(delta)<>CASE WHEN f.state IN ('PENDING','ACCEPTED') THEN 1 ELSE 0 END)
 THEN RAISE EXCEPTION 'Booking accounting mismatch'; END IF;
 IF EXISTS(SELECT FROM orders o JOIN offers f ON f.order_id=o.id
    WHERE (f.state='PENDING' AND (o.status<>'READY' OR o.rider_id IS NOT NULL OR NOT o.paid))
    OR (f.state='ACCEPTED' AND (o.status NOT IN ('READY','PICKED_UP') OR o.rider_id IS DISTINCT FROM f.rider_id))
    OR (f.state='COMPLETED' AND o.status<>'DELIVERED'))
 THEN RAISE EXCEPTION 'Orphan or terminal booking'; END IF;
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
 IF (SELECT count(*) FROM orders WHERE status='DELIVERED')<500
 THEN RAISE EXCEPTION 'Missing deliveries'; END IF;
END $audit$;
SELECT status,count(*) FROM orders GROUP BY status;


