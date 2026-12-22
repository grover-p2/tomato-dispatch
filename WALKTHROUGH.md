# Tomato Dispatch walkthrough

Use this as a study plan for a 15–20 minute solo discussion. Practice with synthetic data. Do the walkthrough yourself and describe only decisions and tests you understand.

## Three lines for the submission

Tomato Dispatch finds nearby riders with spare capacity and gives customers live location and ETA updates.  
Fastify and TypeScript handle the API, PostgreSQL enforces bookings, and Redis and BullMQ run asynchronous dispatch.  
Next, I would add traffic-aware routing and reduce wait times when all rider slots are full.

## A 17-minute practice session

| Time | Show | Explain |
|---|---|---|
| 0–2 min | [Swagger](https://tomato-dispatch-zdzg.onrender.com/docs) and [architecture](ARCHITECTURE.md) | Why a READY request must finish independently of finding a rider |
| 2–5 min | [Order creation](src/orders.ts), [payment](src/payments.ts), [state transitions](src/domain.ts) | Retry the same key. Compare a changed body. Explain why a valid payment still leaves the order PLACED |
| 5–9 min | [Outbox](src/outbox.ts), [dispatch](src/dispatch.ts), [worker](src/worker.ts) | Trace one reservation and two concurrent accepts. Identify the SQL write that rules out a late win |
| 9–12 min | [Location](src/geo.ts), [tracking](src/tracking.ts) | Point out the freshness cutoff, JWT ownership and how an SSE reconnect obtains a new snapshot |
| 12–14 min | [Support model](src/support-model.ts), [tools](src/support.ts) | Explain the model's limited role and how missing facts change the answer |
| 14–17 min | [Audit](AUDIT.md), [CI](.github/workflows/test.yml) | Explain one failure, its reproducer, the repair and a limitation of the simulator |

## Practice questions

**What if two workers see the same free slot?** A GEO search is a candidate list. A worker locks the order and schedule, checks the decision token, locks the rider and slot, then reserves conditionally. Partial unique indexes reject overlapping bookings for the same order or slot. Acceptance changes a pending booking in place. For capacity two, one accepted and one pending already means full.

**What if a rider taps Accept before the deadline but waits for a database lock?** The database checks wall-clock time during the conditional update and trigger. A request processed after expiry gets 409 even with the timeout worker stopped. The [boundary test](test/dispatch.mjs) holds an offer lock through expiry.

**What happens if the worker crashes?** The READY transaction includes the outbox event. Schedule creation and outbox acknowledgement share a statement. The schedule can republish after its lease expires. Once a decision commits, duplicate deliveries see no matching token. The crash test kills an isolated worker after commit and before queue acknowledgement.

**What broke during review?** One example is a 57-second-old observation submitted just now. Tracking hid it three seconds later while discovery originally kept it for a further 57 seconds. Using the earlier of sample and receipt for expiry made the views agree. The first test reused a rider with a newer timestamp, so the corrected fixture uses fresh actors.

**How do pings scale?** Ten thousand riders reporting every five seconds generate about 2,000 updates per second. One Redis script performs ordering, indexing, expiry and publication. The isolated benchmark measures ingestion. Large nearby searches, active SSE subscribers and remote network latency need separate measurement.

**When does ETA change?** Before pickup, the route includes travel to the shop and a pickup allowance. Afterwards it follows the remaining drop-offs. In a batch an intervening stop can affect both customers. Their streams expose only their own order. An unavailable rider fix gives an unknown ETA.

**Where did AI help?** Review the [usage log](README.md#ai-usage-log). Distinguish code generation and testing assistance from the runtime tool selector. Explain a generated assumption that failed a test. The provider has no database permissions, selects a function without arguments and cannot set payment, rider or status. A missing key selects the deterministic path.

**What would you improve?** Choose a measurable problem. With 100 riders and two slots each, at least 100 of 300 simultaneously ready orders must wait for a release. Separate time spent waiting for capacity from queue and query latency before changing retry intervals.

## Rehearse safely

1. Use the [local setup](README.md#start-an-evaluation-instance) for repeated tests. Use the public link in a fresh browser for a quick availability check.
2. Follow the [curl walkthrough](README.md#complete-curl-walkthrough) with your own generated test identities. Keep tokens and signing values off camera.
3. Read the [test output](https://github.com/grover-p2/tomato-dispatch/actions/runs/51083912131) and locate the two moving-fleet results. Explain why the p95 time to first offer differs from the p95 time to acceptance.
4. Before submitting, verify the two URLs, the rules and your own understanding of the code. The submission form locks the links.

