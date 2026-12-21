BEGIN;

-- The existing unique (customer_id, idem) constraint serializes competing inserts.
-- NULL denotes a legacy order whose original JSON was never persisted.
ALTER TABLE orders ADD COLUMN request_body jsonb;

CREATE TABLE order_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  event_type text NOT NULL CHECK (event_type = 'order.ready'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz,
  UNIQUE(order_id,event_type)
);
CREATE INDEX pending_order_events ON order_outbox(created_at) WHERE processed_at IS NULL;

-- Every writer, including a future non-HTTP writer, gets the same atomic event.
CREATE FUNCTION record_ready() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO order_outbox(order_id,event_type) VALUES (NEW.id,'order.ready');
  RETURN NEW;
END $$;

CREATE TRIGGER ready_outbox AFTER UPDATE OF status ON orders
  FOR EACH ROW WHEN (NEW.status='READY' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION record_ready();

-- Preserve existing schedules. The relay uses ON CONFLICT DO NOTHING.
INSERT INTO order_outbox(order_id,event_type)
  SELECT id,'order.ready' FROM orders WHERE status='READY' AND rider_id IS NULL;

COMMIT;

