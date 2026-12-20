# Tomato Dispatch

Fastify and TypeScript delivery API with a separate BullMQ worker. PostgreSQL owns orders, payments, bookings and the durable dispatch schedule. Redis serves GEO searches, last-known coordinates, BullMQ, Pub/Sub and shared rate limits.

[Implementation plan](IMPLEMENTATION_PLAN.md) · [SQL schema](prisma/migrations/20261221000100_initial/migration.sql) · [HTTP tests](test/http.mjs) · [CI](.github/workflows/test.yml)

## Start an evaluation instance

Use Node 24 and Docker Compose v2. Run from this directory.

```sh
node scripts/setup.mjs --eval
docker compose up -d --build --scale worker=2 --wait
```

The first command creates a private .env once with random database, JWT and webhook credentials, ENABLE_EVAL=true and an 8 km surge radius. Existing files are never overwritten. One worker is enough for normal operation. Compose starts PostgreSQL 16 and Redis 7, migrates once and runs the API on port 3000.

- [Swagger UI](http://localhost:3000/docs) and [OpenAPI JSON](http://localhost:3000/openapi.json)
- [Health](http://localhost:3000/health) reports process liveness. [Readiness](http://localhost:3000/ready) checks PostgreSQL and the Redis worker heartbeat.
- Obtain a private admin JWT using `docker compose exec api node dist/src/admin.js`. Tokens expire after 24 hours.
- Stop with `docker compose down`. Named volumes keep the database and Redis data. Preserve .env across restarts.

## Authentication and evaluation mode

`node scripts/setup.mjs` defaults to disabled evaluation. Only `--eval` opts in. In an existing checkout, set ENABLE_EVAL in your private .env and recreate the API container. When disabled the endpoint is absent from routing and OpenAPI. Set WEBHOOK_SECRET in the deployment environment to the evaluator-provided value for official tests. The setup command honors a pre-set URL-safe WEBHOOK_SECRET, otherwise it generates a local one. The local client reads .env. Never publish .env, JWTs or any secrets.

POST /api/eval/actors requires all five fields shown below. Counts must be integers from 0 through 1000 and capacity from 1 through 10. Each request creates exactly the requested number of new independent identities. Rider starting positions are spread within 250 metres of near. GET /api/me reports the authenticated actor's id, uppercase role, capacity and starting_location. It does not expose other actors. Only live pings make riders dispatchable.

JWTs use HS256 with issuer tomato, audience tomato-api and a 24-hour expiry. Each protected request checks that the actor still exists and that its stored role agrees with the signed role. The role names are CUSTOMER, RESTAURANT, RIDER and ADMIN. Reissue older tokens after the upgrade. The eval endpoint cannot create admins. No identity tokens are stored in source control.

## Prisma migrations

[Prisma schema](prisma/schema.prisma) · [Migration SQL](prisma/migrations/20261221000100_initial/migration.sql)

The dedicated migrate image uses Prisma Migrate. The runtime uses parameterized PostgreSQL queries for transactions and row locks. The checked-in SQL also defines the partial unique indexes, view, constraints and slot trigger. Run `docker compose run --rm --no-deps migrate npx --no-install prisma migrate status` to check the database after startup.

For the earlier PostgreSQL release, back up the database and compare the applied 001.sql against this initial migration. Only for an identical existing schema, start postgres alone and baseline with `docker compose run --rm --no-deps migrate npx --no-install prisma migrate resolve --applied 20261221000100_initial` before bringing up the full stack. Fresh databases need no baseline.

## Test each slice

```sh
npm ci
npm run build
npm test
docker compose run --rm --no-deps migrate
npm run test:auth
npm run integration
npm run simulate
npm run simulate -- 300
```

Run the two simulator sizes on separate clean stacks for repeatable results. The integration and simulation commands create test data. Use a disposable instance. BASE_URL overrides the default http://127.0.0.1:3000 origin. Never point these scripts at a customer environment. CI uses two workers, a real 30-second timeout and the 300-order variant. It checks persisted invariants with test/invariants.sql. CI also runs test/silence.mjs in parallel and test/recovery.mjs last on a disposable stack. The latter stops both workers, creates a 22-order backlog, restarts them, checks surge bookings and exercises the rate limiter. The 200-order default and 300-order variant both use 100 moving riders and 10 restaurants. Deliveries are accelerated. A passing simulation demonstrates the tested burst and does not measure sustained daily throughput.

## Evaluation sequence

Use application/json and Authorization: Bearer TOKEN on protected calls. Successful orders include id, total, status, paid, rider_id, location and eta_seconds. IDs are UUIDs. Use decimal coordinates within Redis GEO bounds. Money is a positive integer in minor units. Error example — `{"error":{"code":409,"message":"Offer expired or closed"}}`.

1. POST /api/eval/actors without auth using `{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}`. Each array contains id and token. Riders also include capacity.
2. POST /api/riders/:id/location as each rider using `{"lat":28.611,"lng":77.21}` every five seconds. No dispatch eligibility until the first ping. A location TTL of 60 seconds determines availability.
3. POST /api/orders as the customer with an Idempotency-Key header and `{"restaurant_id":"SHOP_UUID","total":12500,"delivery_location":{"lat":28.63,"lng":77.24}}`. Omit delivery_location to use the customer's coordinates. A matching retry returns 200, a fresh order 201 and a changed request under the same key 409.
4. POST /api/payments/webhook without JWT using the signed raw body. See [the signing helper](scripts/client.mjs). The timestamp must be within five minutes. Amount must match. Both event and order are unique. Replays return 409.
5. POST /api/orders/:id/status as the restaurant with `{"status":"ACCEPTED"}` followed by READY. Payment unlocks acceptance. READY and the queue schedule commit together.
6. GET /api/riders/:id/offers as the rider. POST /api/riders/:id/offers/:offerId/accept with {} or an empty request without Content-Type. The order stays READY with rider_id assigned. GET /api/riders/:id/route returns suggested stops.
7. The assigned rider posts PICKED_UP, then DELIVERED. GET /api/orders/:id is available to participants and admins. Customers may cancel PLACED orders, restaurants through ACCEPTED and admins through READY. Send CANCELLED to the status endpoint.
8. POST /api/support/ask as the customer with `{"order_id":"ORDER_UUID","question":"Why is it late?"}` or “Where is my order?”. GET /api/ops/delays as admin for the 500 oldest active records by last update.

### Sign a mock webhook

```js
import {createHmac} from 'node:crypto'
const raw = JSON.stringify({id:'evt-001',type:'payment.succeeded',data:{order_id:'ORDER_UUID',amount:12500}})
const t = Math.floor(Date.now()/1000)
const hex = createHmac('sha256',process.env.WEBHOOK_SECRET).update(t+'.'+raw).digest('hex')
await fetch('http://localhost:3000/api/payments/webhook',{
  method:'POST',body:raw,headers:{'Content-Type':'application/json','X-Signature':'t='+t+',v1='+hex}
})
```

### Live tracking

```sh
curl -N -H "Authorization: Bearer TOKEN" http://localhost:3000/api/orders/ORDER_UUID/track
```

SSE sends a full JSON snapshot in each data frame. Use fetch streaming for browser clients that need an Authorization header. The customer and admin can subscribe. A subscriber gets current state on connect, invalidations on rider and order changes, and periodic refresh for missed events. Reconnect for latest state. No historical replay. Disable proxy buffering and use a read timeout over 30 seconds.

### Walkthrough

**Two riders race.** All order changes lock the same order first. The worker locks an unoccupied rider slot with SKIP LOCKED. Partial unique indexes enforce one live offer per order and slot. An acceptance converts the existing reservation to ACCEPTED. A second request sees a rider already assigned or a closed offer. Cancellation and delivery release the booking in the same transaction.

**A rider accepts late.** PostgreSQL checks the deadline against clock_timestamp() when updating the offer. A late request returns 409 even before the worker processes the timeout. The next attempt gives untried riders priority by distance, then rotates old candidates. If every rider is full, the job waits 600 ms before retry. A five-second database lease recovers interrupted Redis publication. Redis data loss requires fresh pings. Assigned orders remain assigned when a rider goes offline.

**Location traffic.** A Lua script updates coordinates, a last-seen index, the TTL key and a notification atomically. Redis GEO narrows the candidate set and returns distance order. Expired keys immediately exclude silent riders, and a periodic sweep removes stale index entries. At 100 riders the average is 20 writes per second. No SQL write is needed per ping.

**Batching and ETA.** The planner enumerates legal sequences for up to two orders and uses a greedy fallback above two. The distance model uses a 1.25 route factor at 20 km/h plus two minutes per pickup. Before READY it adds an estimated 12 or 8 minutes. Missing assigned-rider GPS yields null ETA. At 20 or more jobs in one leased batch the worker uses SURGE_RADIUS_KM instead of RADIUS_KM. The default radius is 5 km.

**Support.** A small English multinomial naive Bayes model selects tracking or delay intent. Tools check ownership, load a live snapshot and classify observed milestones. Templates report those facts. No external LLM, traffic claims or inferred kitchen causes. Thresholds are five minutes for restaurant confirmation, twenty for preparation, thirty seconds for assignment, ten minutes for pickup and thirty for transit.

## Deployment boundaries

For a managed deployment, build the migrate Docker target and run it once before npm start and npm run worker using the same DATABASE_URL and dedicated REDIS_URL with no eviction. Run API and worker separately from the same image. Size PostgreSQL for 16 connections per process plus migration headroom. Set WEBHOOK_SECRET and a separate random JWT_SECRET of at least 32 characters. Configure PORT, LOG_LEVEL, ENABLE_EVAL, RADIUS_KM and SURGE_RADIUS_KM as needed. Keep PostgreSQL and Redis on a private network. The Redis scripts assume a single primary. Fixed limits are 1,200 requests per authenticated actor per minute and 30 actor batches per source IP per minute.

The evaluation secret and actor creation are for isolated test environments only. A production rollout needs a private provider secret, trusted pricing from a menu, real identity provisioning, refund handling, TLS, backup and restore tests, monitoring and a sustained load test. The sample trusts the requested total. This release starts a fresh PostgreSQL schema and does not import previous SQLite data.