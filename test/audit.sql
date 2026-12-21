-- Disposable Compose databases only. These triggers are deliberately outside migrations.
CREATE TABLE qa_bookings (
  seq bigserial PRIMARY KEY,
  offer_id uuid NOT NULL, order_id uuid NOT NULL, rider_id uuid NOT NULL,
  slot int NOT NULL, state text NOT NULL, recorded_at timestamptz NOT NULL,
  delta int NOT NULL
);
CREATE FUNCTION qa_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO qa_bookings(offer_id,order_id,rider_id,slot,state,recorded_at,delta)
    VALUES (NEW.id,NEW.order_id,NEW.rider_id,NEW.slot,NEW.state,clock_timestamp(),
      CASE NEW.state WHEN 'PENDING' THEN 1 WHEN 'ACCEPTED' THEN 0 ELSE -1 END);
  RETURN NEW;
END $$;
CREATE TRIGGER qa_capture AFTER INSERT OR UPDATE OF state ON offers
  FOR EACH ROW EXECUTE FUNCTION qa_record();
CREATE VIEW qa_load AS
  SELECT b.*,a.capacity,
    sum(delta) OVER(PARTITION BY rider_id ORDER BY seq) AS load,
    sum(delta) OVER(PARTITION BY rider_id,slot ORDER BY seq) AS slot_load,
    sum(delta) OVER(PARTITION BY order_id ORDER BY seq) AS order_load
  FROM qa_bookings b JOIN actors a ON a.id=b.rider_id;
