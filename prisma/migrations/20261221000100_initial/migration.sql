CREATE TABLE actors(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 role text NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
 lat float8 NOT NULL CHECK(lat BETWEEN -85.05 AND 85.05),
 lng float8 NOT NULL CHECK(lng BETWEEN -180 AND 180),
 capacity int NOT NULL DEFAULT 0 CHECK(capacity BETWEEN 0 AND 10),
 CHECK ((role='rider')=(capacity>0))
);
CREATE TABLE rider_slots(
 rider_id uuid REFERENCES actors, slot int CHECK(slot BETWEEN 1 AND 10),
 PRIMARY KEY(rider_id,slot)
);
CREATE FUNCTION provision_slots() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO rider_slots SELECT NEW.id, generate_series(1,NEW.capacity);
 RETURN NEW;
END $$;
CREATE TRIGGER allocate AFTER INSERT ON actors FOR EACH ROW EXECUTE FUNCTION provision_slots();
CREATE TABLE orders(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 customer_id uuid NOT NULL REFERENCES actors, restaurant_id uuid NOT NULL REFERENCES actors,
 rider_id uuid REFERENCES actors, total bigint NOT NULL CHECK(total BETWEEN 1 AND 9007199254740991),
 lat float8 NOT NULL CHECK(lat BETWEEN -85.05 AND 85.05), lng float8 NOT NULL CHECK(lng BETWEEN -180 AND 180),
 status text NOT NULL DEFAULT 'PLACED' CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
 paid boolean NOT NULL DEFAULT false, idem text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(customer_id,idem), CHECK(paid OR status IN ('PLACED','CANCELLED')),
 CHECK(rider_id IS NOT NULL OR status NOT IN ('PICKED_UP','DELIVERED'))
);
CREATE INDEX active_load ON orders(rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX ops ON orders(updated_at) WHERE status NOT IN ('CANCELLED','DELIVERED');
CREATE VIEW details AS SELECT o.*,a.lat shop_lat,a.lng shop_lng FROM orders o JOIN actors a ON a.id=o.restaurant_id;
CREATE TABLE payments(
 event_id text PRIMARY KEY, order_id uuid UNIQUE NOT NULL REFERENCES orders,
 amount bigint NOT NULL CHECK(amount>0), received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE offers(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),order_id uuid NOT NULL REFERENCES orders,
 rider_id uuid NOT NULL,slot int NOT NULL, FOREIGN KEY(rider_id,slot) REFERENCES rider_slots,
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','ACCEPTED','COMPLETED','EXPIRED','CANCELLED')),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '30 seconds'
);
CREATE UNIQUE INDEX one_booking ON offers(order_id) WHERE state IN ('PENDING','ACCEPTED','COMPLETED');
CREATE UNIQUE INDEX one_slot ON offers(rider_id,slot) WHERE state IN ('PENDING','ACCEPTED');
CREATE INDEX attempts ON offers(order_id,rider_id,expires_at);
CREATE INDEX inbox ON offers(rider_id,expires_at) WHERE state='PENDING';
CREATE TABLE dispatch_jobs(
 order_id uuid PRIMARY KEY REFERENCES orders, due_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz NOT NULL DEFAULT '-infinity'
);
CREATE INDEX due ON dispatch_jobs(due_at);

