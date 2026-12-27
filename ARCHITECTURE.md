# Architecture

One deployable with separate modules.

    client ──HTTP──> API ──> Postgres   (orders, users, offers, payments: source of truth)
                      │ ──> Redis       (rider GEO, queue, pub/sub)
    order READY ──> BullMQ queue ──> dispatch worker ──> offer row
    rider ping ──> Redis GEOADD ──> PUBLISH order:<id> ──> SSE ──> customer

| Module | Job |
|---|---|
| `orders` | idempotent creation, state machine |
| `dispatch` | queue worker, offers, accept, restart recovery |
| `locations` | pings, nearest riders, offline sweep |
| `tracking` | SSE gateway |
| `payments` | signature check, idempotent processing |
| `support`, `delays` | tool-calling support, delay classification |

## No double assignment, no over-capacity
1. Every assignment change runs in a transaction that locks the **order row first, then the rider row**
   (`FOR UPDATE`). The fixed order prevents deadlocks.
2. Under those locks, accept re-checks: offer pending and not expired, order READY with no rider,
   rider `load < capacity`.
3. The database enforces it too: `CHECK (load <= capacity)`, one pending offer per order and one
   accepted offer per order (partial unique indexes).
4. A pending offer reserves capacity, so a rider is never offered more than they can take.

## Offer lifecycle
The worker makes one offer and queues a delayed job for 30.5 s. The job marks the offer expired and offers
the next rider, skipping anyone tried in the last 90 s. A late accept gets `409 OFFER_EXPIRED`, because
expiry is checked with the database clock inside the lock, whether or not the job has run.
Jobs are idempotent, so retries and duplicates are harmless.

## Location writes
A ping is one Redis round trip (GEOADD, ZADD, HGETALL) and no Postgres write. Authorisation is the JWT alone.
100 riders every 5 s is 20 writes/s; 10,000 riders is 2,000/s, still within one Redis node. Beyond that:
shard GEO keys by city or zone and run more API instances, since SSE fan-out already uses pub/sub.
Riders silent for 60 s are filtered out of every query and removed by a sweeper.

## Failure handling
Side effects (queue, publish) happen after commit. If the process or Redis dies in between, `recover()`
runs on start and on Redis reconnect, re-queueing READY orders and rebuilding rider routes from Postgres.
Rider positions return with the next ping.

## AI support
The model can only call `get_order`, which is scoped to the signed-in customer. Its reply is rejected if it
contains a number or order stage that the tool result does not support, and a template built from the same
facts is returned instead. The same fallback covers a missing key, timeout or rate limit.
The check is a heuristic, so the response also carries the raw `facts`. Delay reasons come from
timestamp rules, not from the model.

## ETA
Straight-line distance x 1.3, at 20 km/h, over the rider's planned stops. Before assignment it adds
remaining prep time and 5 minutes to find a rider.

## Known limits
- If a rider goes offline after accepting, the order is not reassigned automatically.
- Publishing after commit is not an outbox: a crash in between can drop one live event.
  A reconnecting client gets a fresh snapshot.
- ETA ignores traffic.
- The dispatch worker shares the web process.
