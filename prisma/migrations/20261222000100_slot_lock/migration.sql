-- Serialize slot provisioning with capacity reduction, even for maintenance SQL.
CREATE OR REPLACE FUNCTION check_slot_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM actors WHERE id=NEW.rider_id AND role='rider'
    AND NEW.slot BETWEEN 1 AND capacity FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid rider slot' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
