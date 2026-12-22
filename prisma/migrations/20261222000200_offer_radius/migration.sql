BEGIN;
-- Existing bookings have no reliable radius. Never guess a surge boundary.
-- New code retires unknown pending offers and leaves accepted bookings alone.
ALTER TABLE offers ADD COLUMN radius_km double precision
  CHECK (radius_km > 0 AND radius_km <= 100);
CREATE FUNCTION freeze_offer_radius() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.radius_km IS DISTINCT FROM OLD.radius_km THEN
    RAISE EXCEPTION 'Offer radius is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER offer_radius BEFORE UPDATE OF radius_km ON offers
  FOR EACH ROW EXECUTE FUNCTION freeze_offer_radius();
ALTER TABLE dispatch_jobs ADD COLUMN last_full_at timestamptz;
COMMIT;
