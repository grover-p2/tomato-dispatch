# Tomato Dispatch

Fastify and TypeScript delivery API with a separate BullMQ worker. PostgreSQL owns orders, payments, bookings and the durable dispatch schedule. Redis serves GEO searches, last-known coordinates, BullMQ, Pub/Sub and shared rate limits.

[Implementation plan](IMPLEMENTATION_PLAN.md) · [SQL schema](prisma/migrations/20261221000100_initial/migration.sql) · [HTTP tests](test/http.mjs) · [CI](.github/workflows/test.yml)

## Start here

[Live API](https://tomato-dispatch-zdzg.onrender.com/) · [Swagger UI](https://tomato-dispatch-zdzg.onrender.com/docs) · [Architecture and data model](ARCHITECTURE.md) · [Audit and benchmarks](AUDIT.md) · [Walkthrough](WALKTHROUGH.md) · [AI usage log](#ai-usage-log)

This is an API submission. The public root redirects to Swagger. A sleeping instance may need up to two minutes to start. Check [readiness](https://tomato-dispatch-zdzg.onrender.com/ready) for `ok`, `postgres`, `redis` and `worker` before testing. Use synthetic data only. No GitHub or Render login is required.

### Test logins

Generate fresh test identities in Swagger with **POST /api/eval/actors → Try it out**. Paste this JSON and choose **Execute**.

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 2,
  "near": { "lat": 28.61, "lng": 77.21 },
  "rider_capacity": 2
}
```

The response contains individual IDs and 24-hour JWTs. In Swagger's **Authorize** dialog paste just the token. In curl use `Authorization: Bearer TOKEN`. Confirm the role using `GET /api/me`. Switch tokens between roles. Never commit tokens or share a screenshot containing them.

| Test identity | Action |
|---|---|
| customers[0] | Place and read an order, subscribe to tracking or ask about it |
| customers[1] | Confirm a different customer receives 403 for the first order |
| restaurants[0] | Advance a paid order to ACCEPTED and then READY |
| riders[0] and riders[1] | Send their own first GPS pings, check offers and let the winner accept, pick up and deliver |
| ADMIN | Local only for this walkthrough. Run `docker compose exec -T api node dist/src/admin.js` against a disposable local stack. No public admin account is distributed. |

For the complete signed payment and SSE sequence use the [curl walkthrough](#complete-curl-walkthrough). The mock sender must use the evaluator's signing value. No shared test passwords are needed.

### Feature status

| Area | Implementation and verification |
|---|---|
| M1 · Roles, validation, API | Implemented. Four JWT roles, owner checks, JSON errors, OpenAPI and disabled-evaluation tests |
| M2 · Orders | Implemented. Lifecycle and cancellation matrix, 50 simultaneous creates with one key |
| M3 · GPS | Implemented. Timestamp ordering, Redis GEO, stale expiry and return to service |
| M4 · Dispatch | Implemented. Transactional outbox, BullMQ retries, 30-second deadlines and SQL slot constraints |
| M5 · Tracking | Implemented. Customer SSE, reconnect, location freshness and distance-based ETA. No traffic or road routing |
| M6 · Payments | Implemented for the mock provider. Raw-body signature, time window, unique event ID and replay acknowledgement |
| M7 · Support | Implemented. Five customer-scoped tools and evidence-based delay categories. LLM selection requires private provider configuration. Fallback works without a key |
| G1 and G2 | Tested in CI with PostgreSQL and Redis containers, two workers and both 100-rider workloads |
| Bonus | Redis rate limits, geographic batching and surge radius expansion enabled by default. Tested with flags on and off |

## Evaluation URLs

| Surface | Public address |
|---|---|
| Deployment origin | [https://tomato-dispatch-zdzg.onrender.com](https://tomato-dispatch-zdzg.onrender.com) |
| Swagger UI | [https://tomato-dispatch-zdzg.onrender.com/docs](https://tomato-dispatch-zdzg.onrender.com/docs) |
| OpenAPI JSON | [https://tomato-dispatch-zdzg.onrender.com/openapi.json](https://tomato-dispatch-zdzg.onrender.com/openapi.json) |
| Health and readiness | [Health](https://tomato-dispatch-zdzg.onrender.com/health) · [Readiness](https://tomato-dispatch-zdzg.onrender.com/ready) |

```bash
export PUBLIC_URL=https://tomato-dispatch-zdzg.onrender.com
curl -fsS --retry 12 --retry-all-errors --retry-delay 5 "$PUBLIC_URL/ready"
```

The [public smoke script](scripts/smoke-public.mjs) checks documentation, ownership, payment replay, dispatch, live tracking, support and delivery. [Run the independent HTTPS check](https://github.com/grover-p2/tomato-dispatch/actions/workflows/public-check.yml) to verify current reachability.

A cold start can take a minute. Wait for all dependency checks to pass. The evaluation service uses Neon PostgreSQL 16 in Singapore. The former Render database expiry no longer applies. Use synthetic data only. The [curl walkthrough](#complete-curl-walkthrough) runs an entire order, and [QA.md](QA.md) explains the isolated stress tests.

## Architecture

```mermaid
flowchart TD
  C[Customer and restaurant] -->|Bearer JWT| A[Fastify API]
  P[Mock payment provider] -->|Signed raw body| A
  R[Rider] -->|GPS and offers| A
  A -->|Transactions| DB[(PostgreSQL)]
  DB -->|READY outbox and leases| W[Dispatch worker]
  W -->|Publish and consume| Q[BullMQ on Redis]
  W -->|Rank live candidates| G[Redis GEO]
  W -->|Reserve numbered slots| DB
  A -->|Atomic GPS writes| G
  G --> N[Redis Pub/Sub]
  A --> N
  N --> S[SSE gateway in each API]
  S -->|Scoped snapshots| C
  A --> T[Customer support tools]
  T --> DB
```

The HTTP process commits READY with the order event. Only the worker publishes and consumes dispatch jobs. An accepted booking and its order change in one transaction. Redis notifications prompt the gateway to reread state. The support model is optional and cannot select the customer or order.

## Hosted deployment

[render.yaml](render.yaml) defines one Docker web service in Singapore, and a private Redis-compatible Key Value instance with no eviction. It disables automatic deploys. For an isolated copy, connect the repository in Render, create a Blueprint from main, review the two resources and supply both the evaluator's mock WEBHOOK_SECRET and a direct TLS DATABASE_URL for an empty PostgreSQL 16 database during approval. Use a dedicated role with schema migration permissions. Keep DATABASE_URL in Render's secret configuration for future deployments. Use the service's assigned HTTPS origin as PUBLIC_URL. Do not send live payments or personal data to this evaluation environment.

| Setting | Provisioning |
|---|---|
| DATABASE_URL | Direct PostgreSQL URL supplied as a secret. Use TLS for Neon |
| REDIS_URL | Private Render Key Value service reference |
| JWT_SECRET | Generated by Render. Use an independent key of at least 32 characters |
| ENABLE_EVAL_ENDPOINTS | true for testing only. Overrides the older ENABLE_EVAL switch |
| WEBHOOK_SECRET | Set manually in the host environment to the brief's exact test value |
| PORT | Assigned by the host. The API binds 0.0.0.0 |
| OPENAI_API_KEY | Optional. Leave unset for deterministic support |
| PUBLIC_SMOKE_ON_DEPLOY | Enables one external HTTPS check per Git revision with a seven-day Redis marker |

The default Docker target uses a non-root process and Tini. [The supervisor](scripts/boot.mjs) validates required variables, checks migration history against the image and starts independent API and worker processes. On a repeat start, each migration directory must match a completed Prisma row by name and file checksum, with no extra rows. A missing, changed, rolled-back or unreadable history invokes Prisma migrate deploy. This check does not detect manual schema edits. A failed migration aborts startup. An unexpected process exit stops its sibling so the platform can restart both. The Compose alternative uses a one-shot migration container and separate runtime images. Use a shared PostgreSQL instance and Redis primary across replicas.

- GET /health checks HTTP liveness. GET /ready returns 200 only after schema access, Redis PING, the tracking subscriber and a recent worker heartbeat succeed. Route public traffic using /ready. Workers expose an internal-only readiness probe on port 9091.
- SIGTERM or SIGINT stops intake, closes SSE, drains HTTP and active BullMQ jobs, then closes Redis and PostgreSQL. Each process has 25 seconds before forced exit. The combined supervisor allows 28 seconds and Compose allows 35. Unfinished jobs recover through leases.
- Run `npm ci && npm run typecheck && npm run lint && npm run build && npm test` with Node 24. [CI](.github/workflows/test.yml) also boots the hosted image, verifies a clean termination, reruns migrations and exercises two API replicas and two workers.
- Review [Render's free plan limits](https://render.com/docs/free). Idle services can sleep after 15 minutes, and a Key Value restart can lose volatile data. Track [Neon compute and network allowances](https://neon.com/docs/introduction/plans). A continuously active worker prevents database sleep. Free plans cannot guarantee uninterrupted service. Warm /ready before the evaluation. Use persistent paid infrastructure and backups for longer retention.

### Verify the public URL

Set PUBLIC_URL to the actual HTTPS origin and supply WEBHOOK_SECRET through the process environment. Run `npm run smoke:public`. The [smoke test](scripts/smoke-public.mjs) has no local default. It checks readiness, docs, OpenAPI, test actors, ownership, idempotency, signature and replay handling, dispatch, GPS, ETA, live events, support and delivery. It leaves a synthetic delivered order. Hosted runs use RENDER_EXTERNAL_URL and emit PUBLIC_SMOKE PASS or PUBLIC_SMOKE FAIL in service logs. A successful health check alone does not verify an end-to-end delivery.

### Database model

| Relation | Durable facts and constraints |
|---|---|
| actors, rider_slots | Role and starting coordinates. An ordinal slot represents one unit of capacity |
| orders, details | Customer, shop, total in minor units, destination, paid flag and optional assigned rider. The view includes pickup coordinates. The customer and idempotency key form a unique pair |
| payments | Unique provider event and unique order, with amount and receipt time |
| order_history | Timestamped milestones including payment, assignment, pickup and delivery |
| order_outbox, dispatch_jobs | Transactional READY event and recoverable schedule with due time, lease ID and failure count |
| offers | Deadline, state and slot reference. Partial unique indexes enforce one active booking per order and slot |

## Try a local delivery on Windows

1. Install Docker Desktop with Linux containers. Extract the repository ZIP into a writable folder.
2. Double-click **Start-Tomato.cmd**. First launch builds images, creates a private .env if missing, migrates PostgreSQL and starts two workers. No host Node installation is required.
3. Open [Local dispatch](http://127.0.0.1:3100) and click **Run delivery**. Expect a single order, one payment, a nearby rider offer and DELIVERED. Each run adds real local test records. The demo signs webhooks on the server.
4. Inspect the [API](http://127.0.0.1:3000/docs) or run `docker compose logs -f worker api` from this folder. **Stop-Tomato.cmd** stops the stack and keeps the database volumes. Keep .env for the next run.

This launcher enables test actor creation and binds both HTTP ports to loopback. Use only on a private development machine. The dashboard is excluded from the default Compose stack. To use it on macOS or Linux, generate .env as below and run `docker compose -f compose.yaml -f compose.local.yaml up -d --build --scale worker=2 --wait`.

## Start an evaluation instance

Use Node 24 and Docker Compose v2. Run from this directory.

```sh
node scripts/setup.mjs --eval
docker compose up -d --build --scale worker=2 --wait
```

The first command creates a private .env once with random database, JWT and webhook credentials, ENABLE_EVAL_ENDPOINTS=true and an 8 km surge radius. Existing files are never overwritten. One worker is enough for normal operation. Compose starts PostgreSQL 16 and Redis 7, migrates once and runs the API on port 3000.

- [Swagger UI](http://localhost:3000/docs) and [OpenAPI JSON](http://localhost:3000/openapi.json)
- [Health](http://localhost:3000/health) reports process liveness. [Readiness](http://localhost:3000/ready) checks PostgreSQL and the Redis worker heartbeat.
- Obtain a private admin JWT using `docker compose exec api node dist/src/admin.js`. Tokens expire after 24 hours.
- Stop with `docker compose down`. Named volumes keep the database and Redis data. Preserve .env across restarts.

## Authentication and evaluation mode

`node scripts/setup.mjs` defaults to disabled evaluation. Only `--eval` opts in. In an existing checkout, set ENABLE_EVAL_ENDPOINTS in your private .env and recreate the API container. When disabled the endpoint is absent from routing and OpenAPI. Set WEBHOOK_SECRET in the deployment environment to the evaluator-provided value for official tests. The setup command honors a pre-set URL-safe WEBHOOK_SECRET, otherwise it generates a local one. The local client reads .env. Never publish .env, JWTs or any secrets.

POST /api/eval/actors requires all five fields shown below. Counts must be integers from 0 through 1000 and capacity from 1 through 10. Each request creates exactly the requested number of new independent identities. Rider starting positions are spread within 250 metres of near. GET /api/me reports the authenticated actor's id, uppercase role, capacity and starting_location. It does not expose other actors. Only live pings make riders dispatchable.

JWTs use HS256 with issuer tomato, audience tomato-api and a 24-hour expiry. Each protected request checks the signed role against a verified identity. GPS ingestion caches that identity for up to 30 seconds. The role names are CUSTOMER, RESTAURANT, RIDER and ADMIN. Reissue older tokens after the upgrade. The eval endpoint cannot create admins. No identity tokens are stored in source control.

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
npm run test:orders
npm run test:location
npm run integration
npm run simulate
npm run simulate -- 300
```

Use a disposable instance. These commands create records, and some race tests deliberately stop workers. BASE_URL selects the HTTP origin. The [CI workflow](.github/workflows/test.yml) runs PostgreSQL 16, Redis 7, two workers and two API processes. See [QA.md](QA.md) for reproducible runs and metric definitions.

### Measured workload

The [controlled CI run](https://github.com/grover-p2/tomato-dispatch/actions/runs/50832899129) used two workers, 100 riders pinging every five seconds, two slots per rider, accelerated preparation and delivery, four rejections and one real timeout per workload. These are CI measurements. The hosted free service uses a different resource budget.

| Orders | Delivered | Elapsed | READY to first offer p50 / p95 / p99 | GPS to SSE p95 | Simulator HTTP errors |
|---|---:|---:|---|---:|---:|
| 200 | 200 | 38.32 s | 114 / 1,062 / 1,668 ms | 47.29 ms | 0 / 5,343 |
| 300 | 300 | 37.30 s | 138 / 8,482 / 8,973 ms | 61.59 ms | 0 / 4,872 |

Both runs had zero duplicate assignments and zero observed capacity violations. With only 200 slots, the larger burst waits for capacity to return. Run load tests on a disposable isolated stack as described in [QA.md](QA.md). Use the single-order smoke check on the public host.

## Operating within free hosting limits

See the [three-version dispatch comparison](QA.md#relay-experiment-22-december-2026) for measured results and limitations. In an active partial batch, signals are grouped for up to 50 ms from the last scan start. An idle worker can wake immediately.

The service keeps its existing web process, worker, database and Redis instance. No scheduled keep-alive requests are required. Render can still take time to start a sleeping container. The schema startup log measures the database check or migration only. It excludes platform startup, pulling the image and waiting for a healthy process.

- The API publishes a short Redis signal after committing READY or freeing a reservation. The worker wakes, reads the durable PostgreSQL records and sends work to BullMQ. Signals carry no order data. Losing one does not lose the order.
- With no pending work each worker executes one database check about every four seconds. The former idle loop issued two queries per second. This reduces the nominal idle relay query count by 87.5%. Active work retains quick checks for retry deadlines. Concurrent readiness requests share an in-flight check without retaining a positive result.
- A release can promote up to eight waiting orders per worker pass that recently saw a full fleet. A fresh nearest-rider search, route checks, row locks and SQL slot constraints still apply. The next scheduled retry covers lost signals and geographically unrelated releases.
- If Redis is cleared, PostgreSQL retains accepted assignments, schedules and unprocessed READY events. Missing GPS hides the rider and ETA until another ping. A worker can republish lost queue jobs after their five-second lease expires. Redis rate-limit counters and GPS history are volatile.
- Fewer SQL queries reduce work and transfer. They do **not** directly reduce Neon compute hours when the service stays awake. Both the recovery query and Render's readiness probe contact PostgreSQL. Let the web instance sleep when idle. Check current quota consumption before any extended load test. Use a disposable local or CI stack for fleet testing.

## Dispatch operations

- Each pending offer stores its original search radius. The inbox, worker and accept transaction compare the latest rider fix to the restaurant using that radius. Moving out of range hides the offer. Acceptance withdraws it, releases the slot and wakes the schedule before returning 409. The worker also checks pending riders about every two seconds. A later change in surge demand does not resize an existing offer. Legacy pending offers with no known radius are withdrawn. Accepted deliveries keep their rider.
- Among due schedules, older READY orders get priority. Work overdue by a second takes precedence in due-time order to prevent starvation. Concurrent workers and skipped locks mean the queue is not strictly FIFO.
- `GET /api/ops/dispatch` requires an admin bearer token. `unassigned_ready` and `oldest_ready_seconds` include pending offers. `pending_offers` counts live reservations. `waiting_over_5s` and `waiting_over_30s` count orders with no live offer. `no_nearby_riders` and `capacity_blocked` count recent searches (last five seconds) with no online candidate or all nearby slots booked, respectively. Route incompatibility or lock contention alone does not indicate a full fleet.
- The simulator polls while orders are prepared and deliveries run independently. For separate first-offer, winning-offer response and total assignment latency see [QA](QA.md#reading-the-simulation-log). Historical numbers above used the original sequential preparation phase.
- The free host can sleep. The public verification workflow retries startup responses including HTML until all three dependencies report ready. An external evaluator still needs to allow startup time. An always-on service requires a separate hosting decision.

## Evaluation sequence

Use application/json and Authorization: Bearer TOKEN on protected calls. Successful orders include id, total, status, paid, rider_id, location and eta_seconds. IDs are UUIDs. Use decimal coordinates within Redis GEO bounds. Money is a positive integer in minor units. Error example — `{"error":{"code":409,"message":"Offer expired or closed"}}`.

1. POST /api/eval/actors without auth using `{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}`. Each array contains id and token. Riders also include capacity.
2. POST /api/riders/:id/location as each rider using `{"lat":28.611,"lng":77.21}` every five seconds. No dispatch eligibility until the first ping. Availability ends 60 seconds after observation or receipt, whichever comes first.
3. POST /api/orders as the customer with an Idempotency-Key header and `{"restaurant_id":"SHOP_UUID","total":12500,"delivery_location":{"lat":28.63,"lng":77.24}}`. Omit delivery_location to use the customer's coordinates. A matching retry returns 200, a fresh order 201 and a changed request under the same key 409.
4. POST /api/payments/webhook without JWT using the signed raw body. See [the signing helper](scripts/client.mjs). The timestamp must be within five minutes. Amount must match. Both event and order are unique. The receipt only contains id, status, total, paid, updated_at and duplicate. A repeated signed event with identical payment data returns 200 and duplicate=true, without another payment or notification. Event ID conflicts or a second payment for an already paid order return 409.
5. POST /api/orders/:id/status as the restaurant with `{"status":"ACCEPTED"}` followed by READY. Payment unlocks acceptance. READY and its outbox event commit together. The worker creates the dispatch schedule.
6. GET /api/riders/:id/offers as the rider. POST /api/riders/:id/offers/:offerId/accept with {} or an empty request without Content-Type. The order stays READY with rider_id assigned. GET /api/riders/:id/route returns suggested stops.
7. The assigned rider posts PICKED_UP, then DELIVERED. GET /api/orders/:id is available to participants and admins. Customers may cancel PLACED orders, restaurants through ACCEPTED and admins through READY. Send CANCELLED to the status endpoint.
8. POST /api/support/ask as the customer with `{"order_id":"ORDER_UUID","question":"Why is it late?"}` or “Where is my order?”. GET /api/ops/delays as admin for the 500 oldest active records by last update.

### Complete curl walkthrough

Use Bash with curl, jq and Node 24. Set PUBLIC_URL to the deployment origin above. Run the blocks in the same shell. The commands create test data and keep tokens in shell variables. Supply the mock signing value from the evaluator brief when prompted.

```bash
set -euo pipefail
BASE="${PUBLIC_URL:?Set the public HTTPS origin first}"
BASE="${BASE%/}"
read -rsp 'Mock webhook signing value ' WEBHOOK_SECRET
echo
export WEBHOOK_SECRET
json=(-H 'Content-Type: application/json')
curl -fsS "$BASE/ready" | jq
actors=$(curl -fsS "${json[@]}" "$BASE/api/eval/actors" -d '{
  "riders":1,"customers":1,"restaurants":1,"rider_capacity":2,
  "near":{"lat":23.2599,"lng":77.4126}
}')
customer="Authorization: Bearer $(jq -r '.customers[0].token' <<<"$actors")"
shop="Authorization: Bearer $(jq -r '.restaurants[0].token' <<<"$actors")"
rider="Authorization: Bearer $(jq -r '.riders[0].token' <<<"$actors")"
sid=$(jq -r '.restaurants[0].id' <<<"$actors")
rid=$(jq -r '.riders[0].id' <<<"$actors")
key=$(node -p 'crypto.randomUUID()')
body=$(jq -nc --arg id "$sid" '{restaurant_id:$id,total:12500,delivery_location:{lat:23.27,lng:77.42}}')
order=$(curl -fsS "${json[@]}" -H "$customer" -H "Idempotency-Key: $key" \
  "$BASE/api/orders" --data-binary "$body")
id=$(jq -er '.id' <<<"$order")
O="$BASE/api/orders/$id"
R="$BASE/api/riders/$rid"
curl -fsS -H "$customer" "$O" | jq
```

Sign exactly the bytes sent to the webhook. Retrying the same event returns duplicate=true.

```bash
raw=$(jq -nc --arg event "$(node -p 'crypto.randomUUID()')" --arg id "$id" \
  '{id:$event,type:"payment.succeeded",data:{order_id:$id,amount:12500}}')
t=$(date +%s)
sig=$(printf '%s.%s' "$t" "$raw" | node -e '
  const crypto=require("node:crypto")
  console.log(crypto.createHmac("sha256",process.env.WEBHOOK_SECRET)
    .update(require("node:fs").readFileSync(0)).digest("hex"))')
curl -fsS "${json[@]}" -H "X-Signature: t=$t,v1=$sig" \
  "$BASE/api/payments/webhook" --data-binary "$raw" | jq
unset WEBHOOK_SECRET
curl -fsS "${json[@]}" -H "$shop" "$O/status" -d '{"status":"ACCEPTED"}' | jq
curl -fsS "${json[@]}" -H "$rider" "$R/location" -d '{"lat":23.2599,"lng":77.4126}' | jq
curl -fsS "${json[@]}" -H "$shop" "$O/status" -d '{"status":"READY"}' | jq
for attempt in {1..40}; do
  offer=$(curl -fsS -H "$rider" "$R/offers" | jq -r --arg id "$id" \
    '.offers[] | select(.order_id==$id) | .offer_id')
  if [[ -n "$offer" ]]; then break; fi
  sleep 0.5
done
curl -fsS "${json[@]}" -H "$rider" "$R/offers/${offer:?No matching offer}/accept" -d '{}' | jq
```

Start the live stream in the background. Keep sending GPS fixes every five seconds during longer manual tests. A terminal snapshot ends the subscription.

```bash
curl -fsSN --max-time 60 -H "$customer" -H 'Accept: text/event-stream' "$O/track" &
stream=$!
sleep 1
curl -fsS "${json[@]}" -H "$rider" "$O/status" -d '{"status":"PICKED_UP"}' | jq
curl -fsS "${json[@]}" -H "$rider" "$R/location" -d '{"lat":23.266,"lng":77.417}' | jq
curl -fsS "${json[@]}" -H "$customer" "$BASE/api/support/ask" \
  -d "$(jq -nc --arg id "$id" '{order_id:$id,question:"Where is my order?"}')" | jq
curl -fsS "${json[@]}" -H "$rider" "$O/status" -d '{"status":"DELIVERED"}' | jq
wait "$stream"
curl -fsS -H "$customer" "$O" | jq
unset actors customer shop rider
```

### Rider location and proximity

Use a rider bearer token matching the UUID in the path. Submit POST /api/riders/:id/location every five seconds. The existing body `{"lat":28.611,"lng":77.21}` still works. Use exactly one of lng or lon. Latitude must be between -85.05 and 85.05 and longitude between -180 and 180. Numeric strings are rejected.

An optional timestamp accepts Unix seconds, Unix milliseconds or RFC 3339 with a timezone. Prefer milliseconds. Example using a current sample in JavaScript:

```js
const body = JSON.stringify({lat:28.611, lon:77.21, timestamp:Date.now()})
```

- A fresh update returns HTTP 200 with ok=true, applied=true and last_seen in Redis server milliseconds. Tracked location.at is the receipt time and observed_at is the normalized observation time.
- Older or equal timestamped observations and samples already 60 seconds old return 200 with applied=false. They cannot change the coordinate, reset presence or publish an event. Clocks more than five seconds ahead return 400.
- Without a timestamp, arrival order wins. A 120-second Redis ordering key preserves the timestamp high-water mark across the offline cutoff. Only a fresh ping brings the rider back. Redis loss clears presence and ordering state.
- GET /api/riders/:id/nearby?radius_km=2 returns up to 100 other online riders sorted by distance, with id and distance_km only. Supply a positive decimal radius up to 100 km. A rider without a live origin receives 409. This lookup describes proximity. Dispatch also checks free slots, attempts and the order state.

Rider JWT signature, expiry and ownership are checked on each ping. A verified actor identity is cached for 30 seconds only on this route. Database role changes may take up to that long to affect GPS ingestion. The rate limit and identity lookup share a Redis pipeline. Accepted pings do not write to PostgreSQL.

### Location throughput

[Measured CI run](https://github.com/grover-p2/tomato-dispatch/actions/runs/50677073615) · [Benchmark code](scripts/bench-location.mjs)

Run these commands on a fresh disposable evaluation instance. They create 15,000 riders across the two runs.

```sh
npm run bench:location -- 5000 4
npm run bench:location -- 10000 4
```

The Node client and Compose services shared a GitHub Actions runner. One API received authenticated HTTP requests with up to 96 connections. For each fleet, the first five seconds populated the identity cache. Three more five-second waves measured warm behavior. The burst released one more wave with no pacing. All 75,000 requests returned 200 and applied=true.

| Riders | Target and measured pings/s | Cold HTTP p95 | Warm HTTP p50 | Warm HTTP p95 | Warm HTTP p99 | Warm scheduled-to-ack p99 |
|---:|---:|---:|---:|---:|---:|---:|
| 5,000 | 1,000 | 4.39 ms | 0.65 ms | 1.56 ms | 3.71 ms | 4.66 ms |
| 10,000 | 2,000 | 9.65 ms | 0.79 ms | 2.66 ms | 5.11 ms | 6.34 ms |

The unpaced 10,000-request batch drained in 915 ms. The paced test is the more useful measure of sustained throughput. The test excludes public network latency and large populations of active tracking subscribers. The 15-second warm interval does not span the 30-second identity refresh cycle. Capacity for multi-hour mixed traffic remains unmeasured.

At five seconds per rider, required updates/s = online riders / 5. Each accepted fix updates two sorted indexes and three expiring values in one cached Lua script. GEO cleanup removes at most 500 old entries per sweep per worker. Missing TTL keys immediately disqualify stale entries even during a cleanup backlog. SSE listeners are indexed by rider and order. Nearby queries fetch candidate fixes in pipelined groups of 512 and recheck exact distances. Dense searches still scale with candidates in the requested circle, even if only 100 are returned.

For larger deployments monitor Redis command latency, memory, API CPU, database pool waits during identity refresh, and SSE fan-out. Stagger five-second client timers, add API replicas behind a load balancer and test dense simultaneous dispatch and tracking. This implementation assumes one Redis primary. Partitioning by city or geographic cell requires explicit routing and boundary queries.

### Order ownership and cancellation

Only a CUSTOMER can create an order. Read access is scoped to the owning customer, owning restaurant, assigned rider and admins. Cancellation revokes rider access. Tracking and support require the owning customer. All order snapshots include id, status and total. A forbidden actor gets 403. An invalid transition or closed cancellation window gets 409. Unknown status values get 400.

| Current state | Who can advance it | Next state | Who can cancel |
|---|---|---|---|
| PLACED | Owning restaurant after verified payment | ACCEPTED | Owning customer, owning restaurant or admin |
| ACCEPTED | Owning restaurant | READY | Owning restaurant or admin |
| READY | Assigned rider after accepting a live offer | PICKED_UP | Admin, including after assignment |
| PICKED_UP | Assigned rider | DELIVERED | Nobody |
| DELIVERED | Nobody | Terminal | Nobody |
| CANCELLED | Nobody | Terminal | Nobody |

Admins cannot substitute for a restaurant or rider on the normal path. Riders cannot cancel orders. Cancellation closes any reservation, removes the dispatch schedule and frees the slot atomically. An already queued worker rechecks state. A previously accepted payment stays recorded. Refunds require a separate provider workflow.

### Idempotency and transaction boundaries

The Idempotency-Key header is mandatory and scoped to one customer. POST /api/orders stores the validated body as JSONB with a unique (customer_id, idem) constraint. Whitespace and object-key order do not affect equality. Explicitly providing the default delivery_location differs from omitting it. One concurrent writer receives 201. Matching retries read the same order's current state with 200. A different valid body gets 409. Pre-migration rows have no original JSON, so their comparison falls back to stored fields and effective coordinates.

The [READY migration](prisma/migrations/20261221000200_order_outbox/migration.sql) writes an order.ready event from an AFTER UPDATE trigger in the same transaction. Rollback discards both changes. No BullMQ calls, matching or scheduling happen in the HTTP status handler. The [worker relay](src/outbox.ts) claims committed rows with FOR UPDATE SKIP LOCKED and persists the schedule and processed_at in one database statement. Cancelled or assigned orders are skipped. The next stage leases that schedule and publishes to BullMQ with at-least-once delivery. Order locks, deadlines and unique bookings make repeats safe.

The [order integration tests](test/orders.mjs) cover all six states, competing submissions, actor permissions, signed-byte changes, stale timestamps and concurrent event replay. To include admin scenarios locally, set ADMIN_TOKEN in the test process from the admin CLI. CI injects this token privately. The recovery test counts committed outbox records and verifies that no dispatch schedules exist while workers are stopped.

### Sign a mock webhook

Set WEBHOOK_SECRET in the API environment to the exact evaluator-supplied test value. Use that same value on the sender and keep it out of Git. Sign the literal UTF-8 bytes sent over HTTP. Send application/json. The timestamp uses Unix seconds and the signature covers the timestamp, a dot and the unchanged body. Verification compares fixed-size HMAC-SHA256 digests with timingSafeEqual and rejects timestamps more than 300 seconds away. The payment transaction locks the order, verifies the amount, inserts the unique event and marks the order paid. It never advances the order status.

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

`GET /api/orders/:id/track` requires the owning customer's JWT. In evaluation mode take the token from `customers[i].token` returned by POST /api/eval/actors. Use that same customer to create the order. Use the returned order id in the URL. Missing or expired credentials return 401. Other customers, riders, restaurants and admins receive 403 for an existing order. Unknown orders return 404. These errors are JSON before streaming begins.

In PowerShell set CUSTOMER_TOKEN and ORDER_ID for the current shell, then choose a reader.

```powershell
# Print raw frames
curl.exe -N -H "Authorization: Bearer $env:CUSTOMER_TOKEN" "http://127.0.0.1:3000/api/orders/$env:ORDER_ID/track"

# Print JSON and reconnect after network interruptions
node scripts/track.mjs $env:ORDER_ID
```

Browser clients should use streaming fetch with the Authorization header. Native EventSource cannot set a custom bearer header. Keep JWTs out of URLs. Use an AbortController to stop reading when the view closes.

**Wire format**

HTTP 200 uses text/event-stream. Each blank line ends a frame. The first control frame advertises the reconnect delay. The first default `message` event contains the current state. Subsequent messages replace the entire snapshot, including nulls. Example for a pickup in transit

```text
retry: 3000

data: {"id":"3470bf5f-0101-4805-9f0c-47cbb6d23762","status":"PICKED_UP","total":24900,"paid":true,"rider_id":"af97db07-2263-4898-a99d-b822e61d38c4","location":{"lat":46.01,"lng":75,"at":1797843600000,"observed_at":1797843600000},"location_status":"live","eta_seconds":251,"eta_source":"distance_estimate"}

: heartbeat

```

- `location_status` is unassigned, live, unavailable or ended. Only the assigned rider's fix is exposed. No customer IDs, other orders, route stops, delivery addresses or payment references are streamed.
- `at` is Redis receipt time and `observed_at` is sample time, both Unix milliseconds. At 60 seconds from the earlier timestamp the service refreshes the snapshot. An unavailable ETA always has a null SSE eta_source. A missing or stale fix clears location and assigned ETA until a fresh ping. Clients should also hide expired points while disconnected.
- Redis Pub/Sub sends order and rider invalidations across API processes. The gateway rereads authorized state and suppresses duplicates. A five-second refresh repairs missed messages. Rapid changes can coalesce. Reconnect to any instance for current state. There is no historical event log or Last-Event-ID replay.
- Idle streams send a comment heartbeat about every 15–20 seconds. Disable proxy buffering and set read timeouts above 35 seconds. The [Node reader](scripts/track.mjs) reconnects after three seconds on unexpected EOF or network failure and drops a stalled connection after 35 seconds. JWT expiry closes the stream. Obtain fresh credentials on 401. Stop on 403 or 404.
- DELIVERED sends zero remaining seconds and CANCELLED sends null. Both clear GPS and end the stream. Disconnect removes listener registrations and timers. Slow connections with over 64 KiB buffered are dropped.

**How to read the estimate**

ETA is remaining seconds. Each leg uses Haversine distance × 1.25 for road detours at 20 km/h, rounded up to whole seconds. This estimates travel from coordinates. It does not use a street network, traffic or actual navigation instructions.

Before payment the ETA is unavailable. After payment and before assignment the estimate includes the restaurant-to-customer leg, two pickup minutes, and 12 minutes of preparation for PLACED or eight for ACCEPTED. With an assigned rider, READY includes rider to restaurant, pickup time and onward delivery. PICKED_UP removes that restaurant stop. On batched routes the estimate can include intervening stops but the stream exposes only this order's ETA.

Run `node --test test/reconnect.mjs` for the reader. On a fresh disposable Compose stack with evaluation enabled, run `node --test test/tracking.mjs` for the HTTP flow. CI connects to a second API through SECOND_API, supplies ADMIN_TOKEN to verify denial, and runs the real 60-second silence test alongside it.

### Rider rejection

A rider can POST an empty JSON object to `/api/riders/:id/offers/:offerId/reject` using the same bearer token as the inbox. Success returns offer_id, order_id and rejected=true. The transaction cancels only that pending booking, frees its slot and wakes the durable schedule. Rejection leaves the order READY. The worker prefers untried riders. A repeated rejection, acceptance of a rejected offer or a late rejection returns 409 while a different rider cannot address that offer.

### Dispatch guarantees and recovery

Every mutation locks its order first. Dispatch and acceptance lock the schedule and existing offer, then serialize route decisions on the rider row. A new reservation locks a physical slot as well. Assigned status changes lock their rider before changing the route. The relay takes short schedule locks in a separate transaction. A job carries a decision UUID shared by republications of the same unfinished attempt. After locking the order the worker validates the UUID under a schedule lock. Once a decision commits or the attempt is abandoned, the token clears and duplicate jobs cannot change the booking.

- Every PENDING or ACCEPTED booking owns a real numbered slot. The composite foreign key and partial unique index prevent sharing it. Load must be below capacity to reserve and can equal capacity afterward. Delivery and cancellation transition the same row out of the live index. There is no counter to decrement twice.
- Acceptance updates the booking and order and deletes the schedule atomically. A deferred [consistency check](prisma/migrations/20261221000300_dispatch_guards/migration.sql) verifies their final state. The database compares the deadline at the acceptance write after acquiring locks. A delayed cleanup cannot extend it.
- Pending riders are checked every two seconds or at the deadline, whichever comes first. Lost presence revokes a pending reservation. A rider already assigned stays responsible and missing GPS is surfaced to operations. Redis and SQL do not share a transaction, so a rider can disappear immediately after a presence check.
- BullMQ retries three times including the initial attempt. After exhaustion, PostgreSQL reschedules with exponential backoff capped at 30 seconds. If publishing or recording the failure crashes, another worker can reclaim the schedule after five seconds. Alert on sustained failures and old due jobs.

Run [dispatch tests](test/dispatch.mjs) only on a disposable evaluation stack. They stop workers and inject an order-specific SQL error. With Node 24 and the stack running, in PowerShell use `$env:ADMIN_TOKEN = docker compose exec -T api node dist/src/admin.js` then `node --test test/dispatch.mjs`. CI also sets SECOND_API to race two independent API processes.

### Walkthrough

**Two riders race.** All order changes lock the same order first. The worker locks an unoccupied rider slot with SKIP LOCKED. Partial unique indexes enforce one live offer per order and slot. An acceptance converts the existing reservation to ACCEPTED. A second request sees a rider already assigned or a closed offer. Cancellation and delivery release the booking in the same transaction.

**A rider accepts late.** PostgreSQL checks the deadline against clock_timestamp() when updating the offer. A late request returns 409 even before the worker processes the timeout. The next attempt gives untried riders priority by distance, then rotates old candidates. If every rider is full, the job waits 500–700 ms before retry. A five-second database lease recovers interrupted Redis publication. Redis data loss requires fresh pings. Assigned orders remain assigned when a rider goes offline.

**Location traffic.** A Lua script updates coordinates, a last-seen index, the TTL key and a notification atomically. Redis GEO narrows the candidate set and returns distance order. Expired keys immediately exclude silent riders, and a periodic sweep removes stale index entries. At 100 riders the average is 20 writes per second. No SQL write is needed per ping.

**Batching and ETA.** The planner enumerates legal sequences for up to two orders and uses a greedy fallback above two. The distance model uses a 1.25 route factor at 20 km/h plus two minutes per pickup. Before READY it adds an estimated 12 or 8 minutes. Missing assigned-rider GPS yields null ETA. Under local supply pressure the worker can expand the normal 5 km search to 8 km. See the controls below.

### Customer support

POST /api/support/ask accepts a customer bearer token and a JSON body with `order_id` and a nonblank `question` of at most 500 characters. In PowerShell, use the same customer and order as the tracking example.

```powershell
$headers = @{Authorization="Bearer $env:CUSTOMER_TOKEN"}
$body = @{order_id=$env:ORDER_ID; question="Has my food been picked up?"} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/support/ask" -ContentType "application/json" -Headers $headers -Body $body
```

**Enabling model calls**

Set OPENAI_API_KEY in the private .env. The default OPENAI_MODEL is gpt-4.1-mini. OPENAI_BASE_URL defaults to https://api.openai.com/v1. Only override it for a trusted Chat Completions endpoint supporting strict tools. Recreate the API with `docker compose up -d --build api`. Compose passes the key only to the API. Never commit credentials or put them in customer requests.

- The API checks ownership before any provider call. Missing credentials return 401. Wrong roles, foreign orders and unknown order IDs return 403 without revealing order existence.
- The provider receives the question with UUIDs and JWT-shaped strings masked. Other information typed into the question may leave the server. The service does not attach account details, GPS, order records or tool results to the model request.
- The model chooses one read-only function via Chat Completions tool_calls. Strict schemas accept no arguments. A server-side dispatcher binds every read to the authenticated customer and the requested order, rechecking ownership after inference. The model cannot choose a different order, execute SQL or write a reply. Templates use only tool results.
- The response includes answer, order_id, status, eta_seconds, delay_reason, intent, selected_tool, tool_calls and mode. With a valid provider call the mode is llm. Missing credentials, a three-second timeout, provider errors, unsupported calls or extra arguments select fallback. The same tools supply the facts in both modes. Free text from the model is discarded.
- Ask “Where is my order?” for get_rider_location, “When will it arrive?” for get_order_eta, “Has my food been picked up?” for get_order_timeline, “Why is it late?” for classify_delay_reason or “What is my order status?” for get_order_details. Common status, delay and ETA fields are evaluated for every answer.
- PostgreSQL records milestones during order writes. Older orders are backfilled only from known creation, payment and READY times. GPS and ETA follow the tracking rules above. Support explicitly reports missing GPS, unavailable estimates and unknown delay causes.

**Evidence used by customer support and admin GET /api/ops/delays**

| Reason | Required evidence |
|---|---|
| PAYMENT_PENDING | Unpaid PLACED order |
| RESTAURANT_PREPARATION | ACCEPTED for at least 20 minutes |
| RIDER_UNAVAILABLE | Unassigned READY order and an empty nearby search within five seconds |
| OFFER_TIMEOUT | Unassigned READY order with a recorded offer expiration at or after its deadline. Early revocations do not qualify |
| PICKUP_DELAY | READY for at least ten minutes since assignment |
| DELIVERY_DELAY | PICKED_UP for at least 30 minutes |
| RIDER_OFFLINE | Assigned rider with no current fix and a recorded last ping at least 60 seconds old |
| UNKNOWN | Closed order or insufficient evidence |

A recorded timeout takes priority over a subsequent empty search. Verified offline status takes priority over elapsed pickup or delivery thresholds. The last-ping timestamp expires after 24 hours and contains no coordinates. Missing Redis records alone do not prove an outage or rider inactivity. The service cannot infer traffic, kitchen staffing or a promised delivery deadline from these signals.

[CI tests](test/support.mjs) use a local [provider fixture](test/provider.mjs) with a separate API instance, real PostgreSQL and Redis. They cover access before inference, all five tools, injected arguments, invented text, invalid calls, provider outage and timeout. Run the PowerShell example above with a configured provider and verify mode is llm to check live credentials.

## Rate limits, batching and surge

All three controls default to true. Set them in the private .env and run `docker compose up -d --build --scale worker=2 --wait`. Keep API and worker settings identical across replicas. Recreate every replica when changing policy. Existing commitments remain valid. Evaluation mode enables test actors and does not bypass the quotas.

| Environment variable | Default | Effect when false |
|---|---|---|
| ENABLE_RATE_LIMITS | true | No Redis request quotas. JWT and ownership checks still run |
| ENABLE_SMART_BATCHING | true | Capacity-only admission. The route planner still estimates every accepted delivery |
| ENABLE_SURGE | true | Searches always stay inside RADIUS_KM |

### Request budgets

A single Redis script increments and expires the counter for the verified JWT subject, HTTP method and Fastify route template. IDs in the path share a budget across both API replicas. Each window lasts 60 seconds from the first request. A 429 uses the normal JSON error body and reports the remaining seconds in Retry-After. A blocked endpoint does not exhaust another endpoint's budget. Health, readiness and documentation remain accessible.

| Route | Requests per minute |
|---|---:|
| POST location | 180 per rider, compared with 12 regular five-second pings |
| GET offers | 1,800 per rider |
| GET track | 120 connection attempts per customer. Stream events are unmetered |
| POST support/ask | 60 per customer |
| Other authenticated routes | 1,200 per user per method and route |
| POST eval/actors | 600 requests and 60,000 provisioning units per source IP (one per request, actor and slot) |
| POST payments/webhook | 6,000 per source IP. Raw-body signature checks still apply |

Public limits use the direct peer address. Account for shared proxy addresses when deploying. Fixed windows allow bursts across boundaries. Use the normal actor batch endpoint for evaluation and avoid exposing evaluation mode on production data.

### Route admission

For a rider with a free slot, the worker checks both pending reservations and active deliveries. Pickup points still to be visited must be within BATCH_PICKUP_KM (2) of the proposed pickup. Each delivery point must be within BATCH_DROP_KM (3) of the new destination. The projected route must add at most BATCH_MAX_DETOUR_SECONDS (300) to each existing stop and to each new stop compared with a solo trip for the new order. The calculation uses the same estimated travel time, pickup allowances and stop order as tracking. The rule applies at reservation and acceptance. It cannot predict future traffic.

Under the rider lock, a fresh query sees reservations committed by earlier workers. A savepoint releases discarded candidate locks before trying another rider. PostgreSQL uniqueness and physical slots remain authoritative. If a pickup or rider movement makes the offer unsuitable before acceptance, the API withdraws it, wakes dispatch atomically and returns 409. Once accepted, a customer sees only their own ETA, including intervening stops.

### Regional pressure

The worker groups paid, unassigned READY orders without a pending offer into 0.04° latitude/longitude cells. It counts demand across leases. Supply is the number of unoccupied physical slots on online riders inside RADIUS_KM of the cell's demand-weighted restaurant centroid. Pending and accepted bookings both reduce supply. The count can stop once supply covers demand.

A cell expands only when demand is at least SURGE_MIN_DEMAND (4), strictly exceeds supply, and is at least SURGE_DEMAND_RATIO (1.5) times supply. Zero supply still requires the demand floor. SURGE_RADIUS_KM (8) bounds the expanded search. Each order still searches from its own restaurant, nearest first among available untried candidates, then retries the oldest attempts. There is no price change or rider score boost. Cell boundaries and centroid supply are approximations. Slot eligibility and route checks are revalidated in the transaction.

See [controlled comparisons](QA.md#bonus-comparisons) for the experiment design.

## AI usage log

This log distinguishes development assistance from the optional model in the running API. ChatGPT and Codex assisted extensively with planning, code generation, tests, deployment, review and documentation.

| Date (IST) | Assistance | How the result was checked |
|---|---|---|
| 21 Dec 2026 | Mapped the brief to modules, replaced an initial SQLite prototype with TypeScript, Fastify, PostgreSQL, Redis and BullMQ, and generated handlers and migrations | Type checks, integration tests, direct database invariants and an end-to-end public delivery |
| 21 Dec 2026 | Generated a simulation, support function adapter, fallback and experiments for rate limits, batching and surge | Controlled provider responses, ownership tests, fault injection, two moving fleets and experiments with flags enabled and disabled |
| 22 Dec 2026 | Reviewed earlier generated code for incorrect assumptions about payment responses, cancelled access, GPS expiry, publication delays, slot changes and tracking | Reproduced failures on disposable services, corrected a test fixture that reused a GPS watermark and reran the [full suite](https://github.com/grover-p2/tomato-dispatch/actions/runs/51083912131) |
| 22 Dec 2026 | Prepared the submission checklist, architecture, audit report and walkthrough | Compared the brief with endpoint schemas, migration SQL, CI logs and deployment status. Added an automated [repository history check](.github/workflows/history.yml) |
| 22 Dec 2026 | Designed post-commit wake-ups, migration verification and recovery tests | Exercised cold and repeat Docker startup, counted idle relay scans, tested notification loss and a disposable Redis reset |

No model decides who may read an order, whether a payment is valid, which rider receives an offer or whether a slot is free. The optional runtime model selects a zero-argument tool. Server code checks ownership and renders information from stored facts. CI exercises an OpenAI-compatible test fixture and fallback. It does not establish live provider performance.

## Deployment boundaries

For a managed deployment, build the migrate Docker target and run it once before npm start and npm run worker using the same DATABASE_URL and dedicated REDIS_URL with no eviction. Run API and worker separately from the same image. Size PostgreSQL for 16 connections per process plus migration headroom. Set WEBHOOK_SECRET and a separate random JWT_SECRET of at least 32 characters. Configure PORT, LOG_LEVEL, ENABLE_EVAL_ENDPOINTS, RADIUS_KM and SURGE_RADIUS_KM as needed. Keep PostgreSQL and Redis on a private network. The Redis scripts assume a single primary. Request budgets are listed above.

The evaluation secret and actor creation are for isolated test environments only. A production rollout needs a private provider secret, trusted pricing from a menu, real identity provisioning, refund handling, TLS, backup and restore tests, monitoring and a sustained load test. The sample trusts the requested total. This release starts a fresh PostgreSQL schema and does not import previous SQLite data.

