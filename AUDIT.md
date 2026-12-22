# Tomato Dispatch engineering review

This is a self-assessment against the supplied backend brief. It is not an official judging result. The baseline is [30776ed](https://github.com/grover-p2/tomato-dispatch/tree/30776ed3799c4e42690643df12e6562581fbde0b) and the tested application revision is [df9c6cd](https://github.com/grover-p2/tomato-dispatch/tree/df9c6cd10435a7ea469327abdeca92d3f709baee).

## Evidence

- [Six regression failures on the original application](https://github.com/grover-p2/tomato-dispatch/actions/runs/51083270384/job/157733696062) and [a delayed SSE refresh](https://github.com/grover-p2/tomato-dispatch/actions/runs/51082964183/job/157732630957). These runs intentionally retain red tests in history.
- [Passing corrected application](https://github.com/grover-p2/tomato-dispatch/actions/runs/51083912131/job/157735922703). The pipeline uses real PostgreSQL and Redis, multiple API and worker processes, experiments enabled and disabled, a controlled provider fixture and SQL invariant checks. It includes 48 passing test executions across configurations. Two feature-dependent cases skip when disabled and run when enabled.
- [Full test procedure](QA.md), [CI job definitions](.github/workflows/test.yml), [public URL checks](.github/workflows/public-check.yml) and [redacted history scan](.github/workflows/history.yml). Run regression tests only on disposable local data. A clean scanner result cannot prove that every secret format was detected.

## Findings and repairs

Locations refer to the original implementation. The checks describe expected behavior after the repair. Use the [regression suite](test/) and [SQL checks](test/audit.sql) with local evaluation identities.

| Severity | File | Regression case and prior behavior | Applied fix and expected result |
|---|---|---|---|
| High | src/api.ts L104 | A legitimate duplicate mock payment received an entire order including private delivery details. The payment itself was recorded once. | Return a restricted payment receipt on first delivery and duplicate acknowledgement. |
| High | src/domain.ts L16 | After admin cancellation of an assigned READY order, the former rider could still read the cancelled order. | Deny rider access after cancellation. Expect 403. |
| High | src/worker.ts L47 and src/dispatch.ts L12 | Delay a queue delivery past the publication lease, reclaim it, then process the original delivery. A replacement decision could invalidate the only runnable job repeatedly. | Preserve the decision UUID across republication until resolved. Expect one pending offer. |
| High | prisma/migrations/20261221000300_dispatch_guards/migration.sql L10 | In the SQL maintenance fixture, reducing capacity while recreating a free second slot could leave an invalid slot. | Migration 20261222000100_slot_lock checks capacity under a shared rider lock. Conflicting maintenance serializes and the invalid slot is refused. |
| High | src/geo.ts L32 | A fresh actor submits a 57-second-old position. After 3.3 seconds tracking hid it while proximity still returned it. | Expire against the earlier of observation and receipt. Both reads exclude the stale fix. |
| Medium | src/tracking.ts L131 | Subscribe with an uppercase UUID and advance the order. Status waited for the periodic five-second refresh. | Normalize identifiers for subscriptions. Expect prompt delivery on the canonical channel. |
| Medium | src/tracking.ts L14 | A new unpaid order displayed an unsupported arrival estimate. | Return a null ETA until paid. Require matching route evidence for location. |
| Medium | src/api.ts L73 | A single large actor request incurred the same request cost as a small request. | Charge a Redis budget proportional to the number of actors. Keep the endpoint behind the evaluation flag. |
| Low | src/api.ts L84 | An invalid event ID containing a NUL character in the payment fixture caused a database error. | Reject the invalid identifier with 400 before persistence. |
| Low | src/api.ts L172 | A pending inbox item included an additional expiry field. | Return exactly offer_id and order_id. The database still enforces expiry. |

## Concurrency checks

- **Creation.** Fifty simultaneous requests share one customer and key. The unique constraint permits one order. A different payload using the same key conflicts.
- **Reservations.** Race jobs against the same order and the last slot. Count both PENDING and ACCEPTED as occupied. A partial unique index on each active order and active slot prevents a second booking.
- **Expiry.** Hold a lock through the deadline with the timeout worker stopped. A late write must fail according to the database clock even if the HTTP request started on time.
- **Recovery.** Terminate an isolated worker after commit and before queue acknowledgement, redeliver jobs and check invariants after cancellation and delivery. Terminal transitions must not release the same slot twice.

## Measured results

These are GitHub runner results from the passing application revision above. They are not measurements of the free public deployment. Times in the three percentile columns are p50 / p95 / p99 in milliseconds.

| Orders / moving riders | Elapsed | Requests | READY to first offer | READY to assignment | SSE propagation |
|---|---|---|---|---|---|
| 200 / 100 | 38.37 s | 5,142 | 148.35 / 1,008.75 / 1,200.38 | 2,160.88 / 7,358.17 / 8,558.36 | 34.85 / 66.39 / 68.87 |
| 300 / 100 | 38.25 s | 4,675 | 341.16 / 9,565.90 / 10,145.11 | 4,234.15 / 14,780.45 / 15,810.00 | 38.47 / 104.93 / 114.72 |

Both runs assigned and completed 100% of orders with zero double assignments, capacity violations or unexpected API errors. Each exercised four declines and one timeout. The workload uses 16 concurrent requests, five-second GPS updates and 24 concurrent streams. It does not issue 300 simultaneous HTTP requests. With 100 riders at capacity two, some of 300 orders must wait for slots. The separate 10,000-rider ingestion test targeted 2,000 updates/s over 30,000 pings with 8.93 ms p95 and zero errors.

## Score estimate

| Rubric | Original | Corrected | Evidence or deduction |
|---|---:|---:|---|
| API and auth | 7/10 | 9/10 | Role, ownership and contract tests. Error response schemas could be more complete. |
| State and idempotency | 15/15 | 15/15 | Transition matrix and simultaneous creation |
| Location | 8/10 | 10/10 | Freshness, ordering, proximity and return after silence |
| Dispatch | 15/20 | 19/20 | SQL constraints and crash recovery. Longer tails under saturation. |
| Realtime | 12/15 | 14/15 | Concurrent streams, reconnects and GPS. ETA omits road traffic. |
| Payments | 8/10 | 10/10 | Raw payload, signature, timestamp, amount and duplicate receipt tests |
| Support | 8/10 | 8/10 | Scoped tools, missing evidence and fallback. External model quality unmeasured. |
| Engineering | 8/10 | 9/10 | Deploy checks, migrations, CI and load tests. Free service can sleep. |
| **Core** | **81/100** | **94/100** | |
| Rate limiting | 7/10 | 8/10 | Redis-backed budgets with variable provisioning cost |
| Batching | 8/10 | 8/10 | Route admission, capacity and ETA checks. Simplified distance model. |
| Surge | 8/10 | 8/10 | Wider search under pressure. Approximate region boundaries. |
| **Including discretionary bonus** | **104/130** | **118/130** | Assumes equal bonus weights and enabled features. Actual bonus is up to judges. |

## Remaining limitations

- **Medium · src/auth.ts L40.** Out-of-band changes to rider roles may take up to the short cache lifetime to propagate. Check with a local role change and a repeat read inside 30 seconds. Invalidate the entry on any future role-management write.
- **Operational · src/dispatch.ts.** An accepted rider going silent hides stale GPS but leaves the assignment in place. Test by stopping pings after acceptance. A future handoff procedure should require confirmation before another rider takes custody.
- **Operational · render.yaml.** Free hosting can sleep or reach quotas. Check readiness after idle periods, monitor usage and allow for startup. A successful check now cannot establish future uptime.
