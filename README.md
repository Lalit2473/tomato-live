# Tomato Live

Order dispatch and live tracking backend: Node.js, Fastify, Postgres, Redis, BullMQ.

- API docs (OpenAPI): `/docs`
- Design: [ARCHITECTURE.md](ARCHITECTURE.md)

## Run locally
Needs Node 20.6+ and Docker.

    docker compose up -d
    cp .env.example .env
    npm install
    npm run dev                 # http://localhost:3000/docs

    npm test                    # integration tests; they FLUSH the Redis at REDIS_URL
    ORDERS=300 SECONDS=120 npm run simulate   # in a second terminal

## Roles
| Role | How to get a token | Can do |
|---|---|---|
| customer | `POST /api/auth/register` | place, view, track, cancel while PLACED, ask support |
| restaurant | register with `location` | ACCEPTED, READY, cancel before READY |
| rider | register | ping location, see and accept offers, PICKED_UP, DELIVERED |
| admin | `ADMIN_EMAIL` / `ADMIN_PASSWORD`, then `POST /api/auth/login` | any legal transition, `/api/admin/delays` |

Send `Authorization: Bearer <token>`. Errors are always `{"error":{"code","message","details?"}}`.

## Request bodies
    POST /api/orders                  (header Idempotency-Key)
    {"restaurant_id":"…","items":[{"name":"Dosa","qty":2,"price":120}],"delivery":{"lat":28.6,"lng":77.2}}
    # delivery is optional (customer's saved location). total = sum of qty x price.

    POST /api/orders/:id/status       {"status":"ACCEPTED"}
    POST /api/riders/:id/location     {"lat":28.61,"lng":77.20}
    POST /api/support/ask             {"question":"why is it late?","order_id":"…"}

## Live tracking (SSE)
    curl -N -H "Authorization: Bearer $TOKEN" $URL/api/orders/$ID/track

Events: `snapshot` (full order), `status` (full order), `location` (`lat`, `lng`, `eta_seconds`, `at`).
Browsers can use `new EventSource(url + '?token=' + jwt)`. The stream closes on DELIVERED or CANCELLED.

## Payment webhook
`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`

Bad or older-than-5-minutes signatures get 401. An identical request sent again gets 409.
The same event id signed again (a provider retry) gets 200 with `duplicate: true` and changes nothing.

## Test hooks
With `EVAL_HOOKS=true`: `POST /api/eval/actors`. Created riders start online at their spawn point.
This endpoint mints tokens without login, so keep it off outside evaluation.

## Bonus features
- **Batching:** a rider with a waiting pickup at the same place and a nearby drop is preferred for the
  second order. `GET /api/riders/:id/route` shows the combined route, and ETAs follow it.
- **Rate limiting:** 20 requests a minute per IP on auth and support.
