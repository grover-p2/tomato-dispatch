# Tomato Dispatch architecture

A restaurant can mark food ready in a single database transaction even when no rider is available. Dispatch continues outside the request. The database decides who owns an order and which physical slots are occupied. Redis answers the separate question of who is nearby right now.

## System boundaries

```mermaid
flowchart TB
  Client["Customer, restaurant and rider clients"] -->|"HTTPS and JWT"| API["Fastify API"]
  Provider["Mock payment provider"] -->|"Signed raw JSON"| API
  API -->|"Orders, payments, reservations"| SQL[("PostgreSQL")]
  API -->|"GPS and request budgets"| Geo[("Redis GEO and expiring keys")]
  SQL -->|"READY outbox and due schedules"| Relay["Worker relay"]
  API -->|"After commit"| Wake["Redis dispatch channel"]
  Wake -->|"Wake on READY or released capacity"| Relay
  Relay -->|"Offer jobs"| Queue["BullMQ on Redis"]
  Queue --> Consumer["Dispatch processor"]
  Consumer -->|"Find online riders"| Geo
  Consumer -->|"Lock and reserve"| SQL
  API -->|"Committed changes"| Pub["Redis Pub/Sub"]
  Geo -->|"GPS updates"| Pub
  Pub --> Gateway["SSE gateway per API process"]
  Gateway -->|"Read current order"| SQL
  Gateway -->|"Read current fix"| Geo
  Gateway -->|"Owner-only snapshot"| Client
```

[API entry point](src/api.ts) and [worker entry point](src/worker.ts) share modules. The gateway lives in the API. The relay and processor live in the worker. Redis GEO, Pub/Sub, budgets and BullMQ use one Redis primary. Compose can scale the worker independently. The hosted [supervisor](scripts/boot.mjs) verifies completed migrations, runs Prisma when needed, then starts two child processes in one web service.

## Data model

```mermaid
erDiagram
  ACTORS ||--o{ ORDERS : "customer and restaurant"
  ACTORS ||--o{ RIDER_SLOTS : owns
  RIDER_SLOTS ||--o{ OFFERS : "reservation history"
  ORDERS ||--o{ OFFERS : attempts
  ORDERS ||--o| PAYMENTS : settles
  ORDERS ||--o{ ORDER_HISTORY : records
  ORDERS ||--o| ORDER_OUTBOX : "becomes ready"
  ORDERS ||--o| DISPATCH_JOBS : schedules
```

| Record | Key and invariant |
|---|---|
| actors and rider_slots | A rider has numbered slots keyed by rider_id and slot. The provisioning trigger validates ordinals against capacity under a shared rider lock. Non-riders have no slots. |
| orders | UUID primary key. Unique customer_id and idem pair. A JSONB request body distinguishes matching retries from conflicting bodies. Total is an integer in minor units. The details view adds pickup coordinates. |
| payments | event_id is globally unique. order_id is also unique. A valid payment sets paid and leaves the order PLACED for the restaurant. |
| offers | Each attempt has an immutable order, rider, slot, search radius and deadline. Partial unique indexes one_booking and one_slot prevent overlapping bookings. Pending and accepted both occupy a slot. Completed preserves the winner without consuming capacity. |
| order_history | One row per order and milestone. Support uses observed facts including payment, pickup and assignment. |
| order_outbox and dispatch_jobs | One READY event per order. A due schedule stores a decision UUID, lease deadline and failure count. Redis queue loss can be repaired from this schedule. |

[Prisma migrations](prisma/migrations) define the schema, triggers and partial indexes. Runtime transactions use parameterized SQL through [pg](src/db.ts) to control row locks and conditional writes.

## From placement to delivery

1. **Place.** The customer supplies an idempotency key. If concurrent inserts collide, the loser reads the winner in a fresh READ COMMITTED statement. Equal JSON returns the same order. A changed body returns 409.
2. **Pay.** A scoped parser checks the signature before parsing JSON. The provider signs the timestamp, a dot and the literal payload bytes. The server uses a five-minute skew window and constant-time comparison. In one transaction it locks the order, verifies the amount, records the unique event and sets paid. A duplicate is acknowledged without another effect.
3. **Prepare.** Only the owning restaurant advances a paid order through ACCEPTED to READY. An AFTER UPDATE trigger inserts the outbox row. A rollback loses both writes together.
4. **Offer.** The relay atomically creates the schedule and marks the outbox processed. Workers prioritize older READY events among due rows, promoting schedules overdue by a second, and claim them with SKIP LOCKED and publish BullMQ jobs. A worker searches live riders by distance from the restaurant. Untried riders come first. Older attempts rotate after all available candidates have been tried.
5. **Accept.** The processor and acceptance endpoint lock the order before its schedule and pending offer. They serialize route checks on the rider. Reservation also locks a free slot. A pending offer becomes ACCEPTED in place, the order gets its rider and the schedule is removed in one commit. A deferred constraint checks agreement.
6. **Finish.** The assigned rider moves READY to PICKED_UP to DELIVERED. Delivery changes ACCEPTED to COMPLETED, releasing one slot. A customer may cancel while PLACED, a restaurant through ACCEPTED and an admin through READY. Cancellation closes the booking and removes the schedule. A repeated terminal transition fails before capacity can change.

### Failure cases

| Event | Recovery and boundary |
|---|---|
| Queue publication fails or a worker dies | A five-second lease permits republication. Retries of an unfinished decision share a token. Completion or explicit rescheduling clears it. An old delivery cannot undo a committed decision. |
| Rider ignores, rejects or goes offline before accepting | Movement beyond the original radius also withdraws a pending offer. A pending booking is checked within about two seconds or at its deadline. Decline requests immediate redispatch. A SQL condition and trigger compare expiry to the database clock at the actual write, even if a request waited on a lock. |
| Every eligible rider is full | Keep READY durable. Retry in roughly 500–700 ms rather than assigning beyond capacity. A locked rider can be skipped during contention. |
| Redis restarts | A fresh ping restores availability. An accepted order stays assigned because losing GPS does not establish that the food was returned. Operations must investigate prolonged silence. |
| A subscriber misses a message | Full snapshots on connect and periodic refresh repair missed invalidations. Reconnection does not replay every intermediate position. |

### Idle work and recovery

The [signal handler](src/signals.ts) latches arrivals while the relay is busy and combines multiple notifications into one pass. A capacity hint survives simultaneous READY signals. Notifications can accelerate a scan but cannot create a booking. The [relay](src/outbox.ts) acknowledges outbox records and detects work in one SQL statement. Newly scheduled rows are invisible to that statement's original snapshot, so selecting an outbox batch also triggers the lease step.

An idle relay waits up to four seconds for a hint. It rechecks on startup and Redis reconnect. With active jobs it checks for due work at roughly 100 ms intervals, draining full batches faster. Partial batches group new signals for up to 50 ms from the scan start to limit repeated SQL scans during release bursts. The SQL fallback bounds notification loss while the worker and its dependencies are running. No in-process timer can wake a suspended host.

### Alternatives considered

| Option | Trade-off |
|---|---|
| PostgreSQL LISTEN/NOTIFY | Can send transactional notifications but needs a stable session and recovery scans after disconnects. The current Redis subscriber works with transaction-pooled database connections. |
| Sleeping until the next scheduled deadline | Could reduce active polling under light load. It needs a cross-worker wake-up when another worker advances a deadline. Measure schedule lateness before increasing intervals. |
| Regional queues for capacity releases | Would reduce unnecessary searches in unrelated regions. Cross-boundary trips and surge radii need overlap. The current bounded promotion keeps one citywide queue. |

## Live tracking and support

The location script uses Redis time, a sample watermark, GEOADD, an expiry index, a fix TTL and publication in one operation. A fix expires 60 seconds after the earlier of receipt and observation. Redis presence is checked again before booking. GPS writes do not update PostgreSQL.

The gateway verifies customer ownership, registers subscriptions, then rereads the order. It sends an immediate full frame and refreshes on order or rider notifications. Five-second refreshes, heartbeats, bounded output buffering, token expiry and disconnect cleanup limit stale or leaked streams. Before payment the ETA is unknown. After assignment it includes the restaurant until pickup. The route uses spherical distance, 225 seconds per kilometre and a two-minute pickup allowance. It cannot account for traffic.

The [model adapter](src/support-model.ts) selects one of five zero-argument functions. The [support service](src/support.ts) checks the authenticated customer before contacting a provider and again when loading the record. The model cannot choose an order ID or supply customer-facing facts. Missing evidence yields an unavailable estimate or UNKNOWN delay. Missing or invalid provider responses select a deterministic fallback.

## Trade-offs and evidence

- SQL constraints make most correctness decisions independent of worker count. A Redis lookup inside the lock adds latency. The wider search is done before opening the transaction.
- Batching checks pickup distance, delivery distance and incremental ETA for all affected stops. Stop enumeration for two orders is tractable. Larger loads use a greedy plan.
- Surge widens the search for a demand-heavy cell while preserving distance order within eligible candidates. The cell centroid is an approximation near boundaries.
- A shared free web service keeps hosting simple but can sleep. Its API and worker share failure and memory limits. A continuously staffed service would separate processes, add alerting and maintain recovery-tested backups.

See [the evaluator guide](README.md), [measured audit](AUDIT.md) and [reproducible QA cases](QA.md).
