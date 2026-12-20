# Tomato Dispatch

Single-city delivery API with a durable SQLite queue, asynchronous worker thread, rider inboxes and live SSE. No npm packages or external services required. Use Node 24, or Node 22.14+ with node:sqlite available. Node 22 may print an experimental SQLite warning.

## Run

```sh
node setup.js
npm run dev
```

Run setup once per checkout. It creates an ignored .env.local with a random JWT secret, the required evaluation webhook secret and ENABLE_EVAL=true. Open [the API reference](http://localhost:3000/docs), [OpenAPI JSON](http://localhost:3000/openapi.json) or [health](http://localhost:3000/health). On Windows use npm.cmd if PowerShell blocks npm.ps1.

```sh
npm test
node timeout.js
node simulate.js --isolated
node simulate.js --isolated 300
```

Tests and isolated simulations create a temporary database and exercise HTTP over a local socket or Windows named pipe. The integration suite runs two dispatch workers. The standalone timeout check waits the full 30 seconds. The simulator creates 100 riders, 10 restaurants and 100 customers, pays and readies 200 orders by default, polls inboxes, accepts in parallel, sends GPS updates every five seconds and accelerates delivery. It asserts unique assignment and load limits. To test a running server, use npm run simulate or node simulate.js 300 with BASE_URL set to its origin. Use a clean evaluation database so unrelated riders cannot receive simulation offers.

## Deploy

After setup, run `docker compose up --build -d`. The named volume preserves /data. For a hosted deployment use the Dockerfile, one instance with a writable local persistent disk at /data, TLS at the reverse proxy, and response buffering disabled for SSE. Forward the configured PORT (default 3000). Use npm start outside Docker with environment variables injected.

| Variable | Evaluation setting |
|---|---|
| JWT_SECRET | Independently generated random secret, at least 32 characters |
| WEBHOOK_SECRET | whsec_aiopen_r2_test |
| ENABLE_EVAL | true for the test deployment only |
| DB_PATH | tomato.db locally, /data/tomato.db in Docker |
| RADIUS_KM | 5 by default |
| SURGE_RADIUS_KM | Optional larger maximum, e.g. 8. Defaults to RADIUS_KM |

Never use test credentials or open actor creation with real customer data. This mock checkout trusts the submitted total. A commercial checkout needs server-side catalog pricing, identity onboarding, refunds and a private payment secret. For a local admin JWT run `node --env-file=.env.local server.js admin` against the same database. Treat the printed token as private. Role tokens expire after 24 hours.

## API walkthrough

All bodies are JSON. Protected requests use `Authorization: Bearer <token>`. Errors have the shape `{"error":{"code":409,"message":"..."}}`. Coordinates are decimal degrees and money uses integer minor units. See client.js for runnable HTTP helpers and simulate.js for the entire sequence.

1. POST /api/eval/actors without auth using `{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}`. Actors begin at near. Each rider must send a first ping to be eligible.
2. As each rider POST /api/riders/:id/location with `{"lat":28.611,"lng":77.21}`. Repeat every five seconds.
3. As customer POST /api/orders with an Idempotency-Key and `{"restaurant_id":"SHOP_ID","total":12500,"delivery_location":{"lat":28.63,"lng":77.24}}`. Destination defaults to customer coordinates. Reusing the same customer and key returns the original order with its current state. Changed payload returns 409.
4. POST /api/payments/webhook without bearer auth. Sign the exact body bytes as in this Node example. The event pays the order. The restaurant still controls acceptance.

```js
import {createHmac} from 'node:crypto'
const raw = JSON.stringify({id:'evt-1',type:'payment.succeeded',data:{order_id:'ORDER_ID',amount:12500}})
const t = Math.floor(Date.now()/1000)
const hex = createHmac('sha256',process.env.WEBHOOK_SECRET).update(t+'.'+raw).digest('hex')
await fetch('http://localhost:3000/api/payments/webhook',{
  method:'POST',body:raw,headers:{'Content-Type':'application/json','X-Signature':'t='+t+',v1='+hex}
})
```

5. As restaurant POST /api/orders/:id/status with `{"status":"ACCEPTED"}`, then READY. As rider GET /api/riders/:id/offers and POST /api/riders/:id/offers/:offerId/accept with an empty body. Acceptance assigns the rider while the order stays READY.
6. GET /api/riders/:id/route shows the rider's ordered stops. The assigned rider posts PICKED_UP then DELIVERED. GET /api/orders/:id is available to that rider, the customer, restaurant and admin.
7. The customer or admin can stream snapshots with `curl -N -H "Authorization: Bearer TOKEN" http://localhost:3000/api/orders/ORDER_ID/track`. Use an authenticated fetch stream in browsers. The first SSE data frame is the current order. Status, assignment and GPS changes push new snapshots. Heartbeat comments arrive every 15 seconds. Reconnect for a fresh snapshot after disconnect. Terminal states close the stream.
8. POST /api/support/ask as customer with `{"order_id":"ORDER_ID","question":"Why is it late?"}` or “Where is my order?”. GET /api/ops/delays as admin lists classifications for up to 500 active orders.

Customers can cancel PLACED orders. Restaurants can cancel through ACCEPTED. Admins can cancel until pickup and can advance legal transitions. Cancellation closes pending offers, removes queued work and releases load. Payment timestamps must be within five minutes. A transaction enforces unique event and order IDs, matching amount and payable state. Duplicate events return 409 without repeating the payment.

## Walkthrough notes

- **Dispatch races.** READY and its queue entry commit together. The worker polls every 100 ms. BEGIN IMMEDIATE acquires SQLite's writer lock before candidate selection or acceptance. A partial unique index limits each order to one pending offer and one winner. Unexpired offers reserve slots alongside READY and PICKED_UP assignments. Accept rechecks rider identity, freshness, load and deadline, then conditionally updates an unassigned paid READY order and deletes its job in the same transaction. Nothing awaits network I/O under the lock.
- **Timeout.** A deadline is stored on both the offer and queue job. An expired offer returns 409 even if the worker has not run yet. The worker tries the nearest untried eligible rider, then the least recently offered rider once all have been tried. With no candidate it retries after 750 ms. Durable jobs survive restarts. An already assigned rider going offline triggers a delay flag and hides stale GPS. Reassignment after pickup requires human handling.
- **Location writes.** Each ping overwrites one actor row using server time. A partial index on latitude strip and longitude narrows the search before Haversine ranking. The eligibility cutoff is 60 seconds. A fleet of 100 riders at five-second intervals averages 20 updates per second. SQLite WAL allows concurrent readers but serializes writers. Benchmark on target hardware before scaling. For multiple hosts move locks and jobs to a transactional server database, use a shared geo index and fan out updates via pub/sub.
- **Batching and surge.** The route planner enumerates legal pickup and drop sequences for two orders, minimizing straight-line distance. Larger loads use greedy routing. ETA estimates 20 km/h with a 1.25 distance factor and two minutes per pickup, plus estimated preparation time before dispatch. No traffic feed. When at least 20 jobs are due, the optional surge radius widens the search. Per-process fixed windows cap authenticated traffic at 1,200 requests per actor per minute and actor creation at 30 batches per source IP per minute.
- **Grounded support.** A local multinomial naive Bayes model distinguishes tracking and delay questions. The handler invokes getOrder and classifyDelay, checks ownership and renders only database facts. Delay codes flag elapsed milestones and location silence. The system cannot infer traffic or a restaurant's internal reason. It is an English two-intent model with deterministic responses.

## Submission

Publish only tracked files to a fresh public repository after unlock. Never include .env.local, local databases or generated test data. GitHub Actions runs integration tests, the 300-order simulation and the Docker build. Submit the public repository URL and deployed /docs URL after checking both from a signed-out session.
