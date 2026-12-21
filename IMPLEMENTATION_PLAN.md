# Tomato | implementation plan

Goal — give evaluators a reproducible API, a separate asynchronous worker and evidence from a clean PostgreSQL and Redis deployment. The previous SQLite release remains in Git history. Start with a fresh database. No production data import is assumed.

## Score → design → evidence

| Area | Decision | Acceptance check |
|---|---|---|
| API and auth 10 | Fastify JSON Schema, signed expiring JWT, owner checks, one error shape, OpenAPI UI | missing token, wrong owner, bad input, docs smoke |
| State and retries 15 | PostgreSQL order lock and customer-scoped idempotency index | parallel create, payload mismatch, skipped state, cancellation |
| Location 10 | Redis GEO + latest point TTL, atomic write and expiry cleanup | order by distance, stale rider excluded |
| Dispatch 20 | transactional outbox, BullMQ workers, unique order and physical rider slots | competing workers, duplicated accepts, timeout, capacity saturation |
| Tracking 15 | authenticated SSE snapshots on subscribe, Redis invalidation, refresh on silence | verify status, movement, ETA change, disconnect |
| Payment 10 | raw bytes, five-minute timestamp window, exact integer amount, event and order uniqueness | changed bytes, stale timestamp, concurrent duplicates |
| Support 10 | strict LLM function calls, scoped read tools and deterministic fallback | late and tracking questions, unrelated customer denied |
| Engineering 10 | versioned SQL, Compose, CI, simulator, readiness and shutdown | fresh stack, migration rerun, real HTTP test suite |
| Bonus | per-route Redis budgets, detour checks under rider locks, regional demand versus free slots | compare identical fixtures with each policy enabled and disabled |

## Contract frozen before coding

Bearer JWT on protected calls. GET /api/me reports the actor and initial coordinates. JWT roles use CUSTOMER, RESTAURANT, RIDER and ADMIN. UUID resource IDs. Money in positive integer minor units. Coordinates use lat and lng. Errors use {error:{code,message}}. GET /docs and /openapi.json expose the contract.

| Method and path | Inputs and results |
|---|---|
| POST /api/eval/actors | gated by ENABLE_EVAL. riders, restaurants, customers, near, rider_capacity. Return arrays of id and token plus rider capacity. Riders must ping before dispatch. |
| POST /api/orders | customer, Idempotency-Key, restaurant_id, total, optional delivery_location defaults to customer point. 201 or 200 replay, 409 changed request. |
| POST /api/payments/webhook | X-Signature t=seconds,v1=hex over timestamp dot raw bytes. id, type payment.succeeded, data.order_id and data.amount. 200 for an identical signed retry, 409 for conflicting payment data. |
| POST /api/orders/:id/status | status. Return updated order. |
| GET /api/orders/:id | customer, owning restaurant, assigned rider or admin. Includes id, total, status, paid, rider_id, location, eta_seconds. |
| POST /api/riders/:id/location | rider's own lat and lng or lon, optional observation timestamp. Every five seconds. |
| GET /api/riders/:id/nearby | positive radius_km up to 100, own live origin, closest 100 other online riders. |
| GET /api/riders/:id/offers | offers array with offer_id, order_id and deadline |
| POST /api/riders/:id/offers/:offerId/accept | no body required. Return assigned READY order. |
| GET /api/riders/:id/route | feasible pickup/drop stops for this rider |
| GET /api/orders/:id/track | owning customer only, SSE data frames containing scoped current state |
| POST /api/support/ask | order_id and question. Return answer, status, delay_reason and tool trace. |
| GET /api/ops/delays | admin, bounded active-order classifications |

## Persistence and transitions

- actors(id, role, lat, lng, capacity). rider_slots(rider_id, slot) enumerates capacity at provisioning. Composite foreign key from offers prevents booking nonexistent slots.
- orders(id, customer_id, restaurant_id, rider_id, total, coordinates, status, paid, key, timestamps). Unique customer and key. The validated request_body JSONB compares retries by JSON value. Older orders fall back to persisted fields.
- payments(event_id primary key, order_id unique, amount). Unpaid → paid once while PLACED. Payment allows restaurant acceptance. Cancellation never silently refunds. Refunds are outside the mock contract.
- PLACED → ACCEPTED → READY by restaurant. READY → PICKED_UP → DELIVERED by assigned rider. Admins can cancel before pickup and cannot advance orders. Customer cancels while PLACED, restaurant through ACCEPTED, admin through READY. Both terminal states are final.
- offers(id, order_id, rider_id, slot, state, expires_at). PENDING → ACCEPTED → COMPLETED, PENDING → EXPIRED or CANCELLED, ACCEPTED → CANCELLED on admin cancellation. Partial unique indexes enforce one live booking per order and per rider slot. Delivered bookings release the slot.
- Rider availability is derived. No recent heartbeat means OFFLINE. Online with unused slots means AVAILABLE. Every slot reserved or occupied means FULL. Offline assigned riders keep their load and trigger an ops flag.
- dispatch_jobs(order_id primary key, due_at, lease_until, lease_id, failures). PostgreSQL atomically records order.ready in order_outbox on the READY transition. The worker materializes a schedule for eligible orders and marks the event processed in one statement. Only workers lease due rows and enqueue BullMQ jobs. Worker rechecks pending presence every two seconds or at expiry, and retries unmatched orders after 500–700 ms. A fresh UUID fences each publication. Exhausted jobs return to the schedule with capped backoff. Acceptance or cancellation removes the schedule.

## Failure and concurrency review

1. Always lock order before changing payment, offer or assignment. Concurrent acceptance and cancellation serialize. Compare expiry with the database clock after locking. Only an unassigned paid READY order can gain an assignment.
2. Search live Redis candidates in distance order. Prefer untried riders, then rotate oldest attempts. Lock the rider and a free PostgreSQL slot with SKIP LOCKED. Read pending and accepted routes after acquiring the rider lock. Recheck detours before acceptance. Database indexes backstop competing workers. Expired bookings remain conservative reservations until the worker clears them.
3. Queue publication can fail after the database commits. A bounded lease makes the job eligible again. Duplicate deliveries recheck state and current deadline. A worker crash rolls back unfinished transactions. Redis loss requires new rider pings, while PostgreSQL retains the queue and assignments.
4. SSE is a latest-state feed. Subscribe before initial read, serialize refreshes, bound slow readers, refresh periodically after missed notifications, close on JWT expiry or terminal status. Avoid publishing customer data on Redis channels.
5. 100 riders at five-second intervals average 20 writes/s. At capacity two only 200 simultaneous bookings are possible. Keep the other 100 orders queued until slots return. Use bounded database pools and worker concurrency. Test 300 orders within 120 seconds with simulated pickups and deliveries. Record measured results separately from targets.

## Independent slices

| Slice | Files | Verification |
|---|---|---|
| 1 | package, tsconfig, src/domain.ts, test/domain | build and pure state/ETA/route tests |
| 2 | prisma/schema.prisma, prisma/migrations, src/db.ts | run migration twice, check constraints |
| 3 | src/api.ts, src/orders.ts, src/auth.ts | actors, roles, payment and idempotency tests |
| 4 | src/geo.ts, src/dispatch.ts, src/worker.ts | test/dispatch.mjs covers lease loss, expired acceptance without workers, queue duplicates, rider dropout, exhausted attempts and concurrent capacity tests |
| 5 | src/tracking.ts, src/support.ts, src/support-model.ts, src/delays.ts | SSE and grounded answers |
| 6 | scripts, Dockerfile, compose.yaml, CI and README | two workers, simulator, image build and walkthrough |

Release gates — run tests against real backing services, keep the evaluation secret separate from JWT signing, disable actor creation on non-evaluation instances, and verify live readiness before handing out a deployment URL. Production onboarding, catalog pricing, provider refunds, TLS and managed backups remain operator responsibilities.

