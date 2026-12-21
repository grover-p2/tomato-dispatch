BEGIN;
CREATE TABLE order_history (
  order_id uuid NOT NULL REFERENCES orders(id),
  event text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(order_id,event)
);
-- Existing orders only have reliable timestamps for creation, payment and READY.
INSERT INTO order_history SELECT id,'PLACED',created_at FROM orders;
INSERT INTO order_history SELECT order_id,'PAID',received_at FROM payments;
INSERT INTO order_history SELECT order_id,'READY',created_at FROM order_outbox;
CREATE FUNCTION record_order_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO order_history(order_id,event) VALUES (NEW.id,NEW.status);
  END IF;
  IF NEW.paid AND (TG_OP='INSERT' OR NOT OLD.paid) THEN
    INSERT INTO order_history(order_id,event) VALUES (NEW.id,'PAID');
  END IF;
  IF NEW.rider_id IS NOT NULL AND (TG_OP='INSERT' OR OLD.rider_id IS NULL) THEN
    INSERT INTO order_history(order_id,event) VALUES (NEW.id,'ASSIGNED');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_history_update AFTER INSERT OR UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION record_order_history();

-- Early offline revocations also use EXPIRED. Preserve the actual transition time.
ALTER TABLE offers ADD COLUMN expired_at timestamptz;
CREATE FUNCTION stamp_expiration() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.expired_at:=clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER offer_expiration BEFORE UPDATE OF state ON offers
  FOR EACH ROW WHEN (NEW.state='EXPIRED') EXECUTE FUNCTION stamp_expiration();
ALTER TABLE dispatch_jobs ADD COLUMN last_empty_at timestamptz;
COMMIT;
