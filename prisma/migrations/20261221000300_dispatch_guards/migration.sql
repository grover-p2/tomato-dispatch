BEGIN;
ALTER TABLE dispatch_jobs
  ADD COLUMN lease_id uuid,
  ADD COLUMN failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0);
ALTER TABLE orders ADD CONSTRAINT assigned_state
  CHECK (rider_id IS NULL OR status IN ('READY','PICKED_UP','DELIVERED','CANCELLED'));

-- one_booking and one_slot from the initial migration enforce exclusivity.
-- Never allow an extra ordinal to turn into extra carrying capacity.
CREATE FUNCTION check_slot_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM actors WHERE id=NEW.rider_id AND role='rider'
                 AND NEW.slot BETWEEN 1 AND capacity) THEN
    RAISE EXCEPTION 'Invalid rider slot' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER slot_capacity BEFORE INSERT OR UPDATE ON rider_slots
  FOR EACH ROW EXECUTE FUNCTION check_slot_capacity();
CREATE FUNCTION guard_capacity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.capacity<>OLD.capacity AND EXISTS (
    SELECT FROM rider_slots WHERE rider_id=OLD.id AND slot>NEW.capacity
  ) THEN
    RAISE EXCEPTION 'Remove unused upper slots before reducing capacity' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capacity_change BEFORE UPDATE OF capacity ON actors
  FOR EACH ROW EXECUTE FUNCTION guard_capacity_change();

-- Write-time check even if a transaction waited for the offer lock.
CREATE FUNCTION check_offer_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state<>'PENDING' THEN
      RAISE EXCEPTION 'Offer must start pending' USING ERRCODE='23514';
    END IF;
  ELSE
    IF (OLD.order_id,OLD.rider_id,OLD.slot,OLD.expires_at) IS DISTINCT FROM
       (NEW.order_id,NEW.rider_id,NEW.slot,NEW.expires_at)
       OR NOT ((OLD.state='PENDING' AND NEW.state IN ('EXPIRED','CANCELLED','ACCEPTED'))
            OR (OLD.state='ACCEPTED' AND NEW.state IN ('COMPLETED','CANCELLED'))) THEN
      RAISE EXCEPTION 'Invalid booking change' USING ERRCODE='23514';
    END IF;
    IF NEW.state='ACCEPTED' AND OLD.expires_at<=clock_timestamp() THEN
      RAISE EXCEPTION 'Offer expired' USING ERRCODE='P3001';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER offer_transition BEFORE INSERT OR UPDATE ON offers
  FOR EACH ROW EXECUTE FUNCTION check_offer_transition();

-- Offer and order are updated by separate statements but must agree at COMMIT.
CREATE FUNCTION verify_booking() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  oid uuid;
  ord orders%ROWTYPE;
  booking offers%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='orders' THEN oid:=NEW.id;
  ELSIF TG_OP='DELETE' THEN oid:=OLD.order_id;
  ELSE oid:=NEW.order_id;
  END IF;
  SELECT * INTO ord FROM orders WHERE id=oid;
  SELECT * INTO booking FROM offers WHERE order_id=oid
    AND state IN ('PENDING','ACCEPTED','COMPLETED');
  IF booking.state='PENDING' THEN
    IF ord.status='READY' AND ord.paid AND ord.rider_id IS NULL THEN RETURN NULL; END IF;
  ELSIF booking.state='ACCEPTED' THEN
    IF ord.status IN ('READY','PICKED_UP') AND ord.paid AND ord.rider_id=booking.rider_id THEN RETURN NULL; END IF;
  ELSIF booking.state='COMPLETED' THEN
    IF ord.status='DELIVERED' AND ord.rider_id=booking.rider_id THEN RETURN NULL; END IF;
  ELSIF ord.rider_id IS NULL OR ord.status='CANCELLED' THEN RETURN NULL;
  END IF;
  RAISE EXCEPTION 'Order and booking disagree' USING ERRCODE='23514';
END $$;
CREATE CONSTRAINT TRIGGER validate_order_booking AFTER INSERT OR UPDATE ON orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_booking();
CREATE CONSTRAINT TRIGGER validate_offer_order AFTER INSERT OR UPDATE OR DELETE ON offers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_booking();
COMMIT;

