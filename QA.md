# Dispatch QA

The [workflow](.github/workflows/test.yml) is the full executable test sequence. Use Node 24, Docker Compose v2 and a **fresh, disposable project** with ports 3000–3002 free. Run it in an isolated checkout. The suite creates evaluation accounts, injects SQL failures, kills a test process, stops workers and exercises real payment signatures with a generated test secret. Keep production URLs and secrets out of this environment.

## Reproduce the core races and workloads

Run in Bash from a fresh checkout with no .env. The tests use real services. No host database is required.

```bash
set -euo pipefail
export COMPOSE_PROJECT_NAME=tomato_qa_$(date +%s)
node scripts/setup.mjs --eval
npm ci
npm run build
npm test
docker compose up -d --build --scale worker=2 --wait --wait-timeout 180
db() { docker compose exec -T postgres psql -U tomato -d tomato -v ON_ERROR_STOP=1; }
db < test/audit.sql
docker compose run -d --no-deps -p 127.0.0.1:3001:3000 -e ENABLE_EVAL_ENDPOINTS=false api
export SECOND_API=http://127.0.0.1:3001
export DISABLED_URL=$SECOND_API
curl -fsS --retry 20 --retry-delay 1 --retry-all-errors "$SECOND_API/ready"
export ADMIN_TOKEN="$(docker compose exec -T api node dist/src/admin.js)"
npm run test:auth
npm run test:orders
node --test test/dispatch.mjs
node --test test/tracking.mjs
node --test --test-concurrency=3 test/http.mjs test/location.mjs test/silence.mjs
QA_DB=1 npm run simulate
QA_DB=1 npm run simulate -- 300
db < test/invariants.sql
node test/recovery.mjs
npm run bench:location -- 5000 4
npm run bench:location -- 10000 4
docker compose down --remove-orphans
```

The final command preserves the project volumes. Use a fresh project for another run. Test-only audit triggers must be installed once before any offers. Keep the same shell for all commands. The workflow also exercises the dashboard and support provider fixture. To run only the simulator against an existing isolated evaluation instance with no SQL access, omit QA_DB. It then reports client observations only. The webhook secret in the sender environment must match that instance.

## Failure scenarios

| Test | Evidence |
|---|---|
| orders.mjs | 50 requests sharing one customer and key, one 201 and 49 matching 200 responses, conflicting bodies, signed replay races, forged signatures and ownership |
| dispatch.mjs | 40 READY orders, 8 slots and 240 competing accepts across API processes. Repeated delivery and cancellation, 24 orders competing for one remaining slot and parallel rejections |
| dispatch.mjs | 40 duplicate BullMQ deliveries, abandoned lease, stale and replacement offers racing, exhausted retries and early offline revocation |
| dispatch.mjs | A PostgreSQL lock holds an acceptance across the actual 30-second deadline. The test checks the wait in pg_stat_activity before the lock releases. Both workers are stopped. The expired write must return 409 |
| dispatch.mjs | Pause INSERT while dispatch owns the order lock, observe cancellation waiting, then check the booking and schedule. Also race acceptance against cancellation |
| dispatch.mjs | A separate BullMQ process runs the real dispatch transaction then receives SIGKILL before returning. A second processor must recover the stalled job with the same ID and preserve exactly one offer |
| tracking.mjs, silence.mjs | Owner-only access, cross-API updates, reconnect, shared rider privacy and real 60-second inactivity |
| simulate.mjs | Two workloads with 100 moving riders, 10 restaurants and capacity two. Separate pools of up to 16 concurrent clients for order preparation, polling, delivery and GPS, 50–149 ms simulated preparation, signed payments and accelerated deliveries. Each batch holds capacity for at least 5.1 seconds before release |

## Reading the SIMULATION log

The two sizes use separate fleets and geographic areas. Each run deliberately ignores one offer for the full 30 seconds and explicitly rejects four. Set TIMEOUT_OFFERS to 0 or 1 and REJECT_OFFERS to a nonnegative integer to vary the mix. Polls overlap preparation, pickup and delivery. A counter reports how many orders were accepted before the last READY response. Use `TIMEOUT_OFFERS=0 RIDERS=100 QA_DB=1 npm run simulate -- 1000` and repeat on a fresh stack with `RIDERS=500` to separate rider supply from scheduler delays. Never run fleet simulations on the shared deployment.

- **dispatchMs** measures the READY history timestamp to the first pending offer in PostgreSQL. **assignmentMs** measures READY to successful acceptance. **winningOfferToAcceptMs** isolates the successful offer from its issue to acceptance. **firstOfferOver5s** and **firstOfferOver30s** count slow first offers. All use server-side row timestamps inside transactions, before commit. **firstObservedMs** includes the client polling delay from the READY request to receipt of the first inbox result.
- **assignmentSuccessPct** is distinct accepted orders divided by requested orders. **doubleAssignments** and **capacityViolations** count client observations. QA_DB also checks the stored winners and peak combined pending plus accepted load across all observed booking transitions.
- **apiErrorPct** counts HTTP errors or transport failures divided by simulator API attempts, including stream connections. Deliberate negative requests from the race suite are excluded. The simulator follows a replacement offer after a 409 route withdrawal caused by concurrent pickups or GPS changes. These still count in **apiErrors** and **apiErrorPct**. **routeWithdrawals** tracks only that specific response and **unexpectedErrors** must be zero. The SQL audit checks the exact sum of declines and withdrawals against cancelled reservations. Other HTTP failures abort the run. A run without a final summary is incomplete.
- **gpsPerSecond** includes the initial wave and each five-second update wave through the end of the timed run. **gpsMs** measures individual request times. The larger location benchmarks separately measure paced and burst throughput.
- **sseGpsMs** measures elapsed client time from sending a matching GPS ping until the updated customer frame is read. Up to 24 distinct order streams are open concurrently across batches. The test checks the order and rider IDs. Reported percentiles use nearest rank in milliseconds. The simulator clock starts after actor provisioning and ends after delivery and pending pings, before the SQL audit.
- **test/invariants.sql** checks historical reservation and release counts, overlapping rider slots and orders, duplicate winners, mismatched assignments, terminal bookings, remaining schedules, outbox consistency and payments. The audit uses a sequence to order captured changes, with per-run database queries restricted to simulator order IDs. Audit instrumentation adds overhead.

The tests exercise an accelerated workload on a single runner. They do not establish production throughput or citywide routing accuracy.

## Bonus comparisons

The workflow runs [test/bonus.mjs](test/bonus.mjs) twice in a disposable stack. It stops ordinary workers before starting a baseline worker and API with all three features disabled. It stops that pair before starting two normal workers with policies enabled. Fixtures use identical distances at different longitudes to avoid cross-run riders, and separate customer identities for rate limits. Each comparison isolates the outcome being tested. Read EXPERIMENT JSON records in the CI log.

- **Quotas.** Submit twelve regular location samples then another 188 within one window. Alternate between API replicas when enabled. Check Retry-After, the same rider's inbox and a different rider's location.
- **Batching.** Place deliveries on opposite sides of the pickup with the closest rider already assigned and a second rider about one kilometre away. Compare summed estimated route kilometres, including the second rider's pickup leg. Repeat with aligned drops, asserting both customer ETAs match the planned stops. Race incompatible pending orders and move an assigned rider between reservation and acceptance.
- **Surge.** Fill a nearby rider's last slot and create six more READY orders. Check a rider about 6.7 km away, another beyond 8 km and a separate low-demand region. Count offers after 2.2 seconds.

These fixtures show the effects on synthetic geography. The 200- and 300-order simulations separately exercise the default configuration under load.
