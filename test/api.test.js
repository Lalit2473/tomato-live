// Integration tests against real Postgres and Redis (use throwaway databases).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, { EVAL_HOOKS: 'true', OFFER_TTL_MS: '1500', DISPATCH_RETRY_MS: '200', REOFFER_AFTER_MS: '60000' });
const { buildApp } = await import('../src/app.js');
const { redis } = await import('../src/redis.js');
const { sign } = await import('../src/modules/payments.js');

let app;
let base;
const near = { lat: 28.6139, lng: 77.209 };

before(async () => {
  await redis.flushdb();
  app = await buildApp();
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});
after(() => app.close());
beforeEach(() => redis.del('riders:geo', 'riders:seen')); // only this test's riders are online

async function call(method, path, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...((body || raw) && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: raw ?? (body && JSON.stringify(body)),
  });
  return { status: res.status, body: await res.json() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const actors = async (riders = 0) =>
  (await call('POST', '/api/eval/actors', { body: { riders, restaurants: 1, customers: 1, near } })).body;
const place = (a, key = crypto.randomUUID(), qty = 2) =>
  call('POST', '/api/orders', {
    token: a.customers[0].token,
    headers: { 'Idempotency-Key': key },
    body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', qty, price: 120 }] },
  });
const event = (order, id = crypto.randomUUID(), amount = order.total) =>
  JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount } });
const webhook = (raw, signature = sign(raw, Math.floor(Date.now() / 1000))) =>
  call('POST', '/api/payments/webhook', { raw, headers: { 'X-Signature': signature } });
const move = (id, status, token) => call('POST', `/api/orders/${id}/status`, { token, body: { status } });
async function readyOrder(a) {
  const order = (await place(a)).body;
  await webhook(event(order));
  await move(order.id, 'ACCEPTED', a.restaurants[0].token);
  await move(order.id, 'READY', a.restaurants[0].token);
  return order;
}
const offers = async (r) => (await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
const accept = (r, offerId) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });
const getOrder = async (a, id) => (await call('GET', `/api/orders/${id}`, { token: a.customers[0].token })).body;

test('parallel retries with one Idempotency-Key create one order', async () => {
  const a = await actors();
  const results = await Promise.all(Array.from({ length: 10 }, () => place(a, 'same-key')));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal((await place(a, 'same-key', 5)).status, 422);
});

test('state machine rejects illegal moves and unpaid acceptance', async () => {
  const a = await actors();
  const order = (await place(a)).body;
  const restaurant = a.restaurants[0].token;
  assert.equal((await move(order.id, 'ACCEPTED', restaurant)).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await move(order.id, 'DELIVERED', restaurant)).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await move(order.id, 'ACCEPTED', a.customers[0].token)).status, 403);
  assert.equal((await move(order.id, 'CANCELLED', a.customers[0].token)).body.status, 'CANCELLED');
});

test('webhook rejects forged, stale, replayed and wrong-amount events', async () => {
  const a = await actors();
  const order = (await place(a)).body;
  const raw = event(order, `evt_${order.id}`);
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await webhook(raw, sign(raw, now, 'wrong-secret'))).status, 401);
  assert.equal((await webhook(raw, sign(raw, now - 3600))).status, 401);
  assert.equal((await webhook(event(order, crypto.randomUUID(), 1))).status, 422);
  const good = sign(raw, now);
  assert.equal((await webhook(raw, good)).status, 200);
  assert.equal((await webhook(raw, good)).status, 409);
  assert.equal((await webhook(raw, sign(raw, now + 1))).body.duplicate, true);
});

test('racing accepts: no double assignment, no rider over capacity', async () => {
  const a = await actors(5);
  const orders = await Promise.all(Array.from({ length: 15 }, () => readyOrder(a)));
  for (let round = 0; round < 8; round += 1) {
    await sleep(250);
    await Promise.all(a.riders.map(async (r) => {
      for (const o of await offers(r)) {
        const results = await Promise.all([accept(r, o.offer_id), accept(r, o.offer_id)]);
        results.forEach((x) => assert.ok([200, 409].includes(x.status)));
      }
    }));
  }
  const assigned = (await Promise.all(orders.map((o) => getOrder(a, o.id)))).filter((o) => o.rider_id);
  assert.equal(assigned.length, 10); // 5 riders x capacity 2
  for (const r of a.riders) assert.equal(assigned.filter((o) => o.rider_id === r.id).length, 2);
});

test('a late accept is refused and the order moves to the next rider', async () => {
  const a = await actors(2);
  const order = await readyOrder(a);
  await sleep(300);
  const holder = (await offers(a.riders[0])).length ? 0 : 1;
  const [first] = await offers(a.riders[holder]);
  assert.equal(first.order_id, order.id);
  await sleep(2600);
  assert.equal((await accept(a.riders[holder], first.offer_id)).body.error.code, 'OFFER_EXPIRED');
  const next = a.riders[1 - holder];
  const [second] = await offers(next);
  assert.equal((await accept(next, second.offer_id)).body.rider_id, next.id);
});

test('tracking stream delivers rider location, ETA and status', async () => {
  const a = await actors(1);
  const order = await readyOrder(a);
  await sleep(300);
  const [offer] = await offers(a.riders[0]);
  await accept(a.riders[0], offer.offer_id);

  const controller = new AbortController();
  const stream = await fetch(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`, { signal: controller.signal });
  let text = '';
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  const until = async (needle) => { while (!text.includes(needle)) text += (await reader.read()).value; };
  await until('event: snapshot');
  await call('POST', `/api/riders/${a.riders[0].id}/location`, { token: a.riders[0].token, body: near });
  await until('event: location');
  assert.match(text, /eta_seconds/);
  await move(order.id, 'PICKED_UP', a.riders[0].token);
  await until('PICKED_UP');
  controller.abort();
});

test('silent riders are not offered orders', async () => {
  const a = await actors(1);
  await redis.zadd('riders:seen', Date.now() - 61_000, a.riders[0].id);
  await readyOrder(a);
  await sleep(500);
  assert.equal((await offers(a.riders[0])).length, 0);
});

test('support answers from real order data only', async () => {
  const a = await actors();
  const order = (await place(a)).body;
  const res = await call('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'where is my order?' } });
  assert.equal(res.body.order_id, order.id);
  assert.equal(res.body.status, 'PLACED');
  assert.match(res.body.answer, /payment has not been confirmed/);
  const stranger = await actors();
  const denied = await call('POST', '/api/support/ask', { token: stranger.customers[0].token, body: { question: 'where?', order_id: order.id } });
  assert.equal(denied.status, 404);
});
