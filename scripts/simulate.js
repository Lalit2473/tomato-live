// Load simulator. Usage:
//   BASE_URL=http://localhost:3000 RIDERS=100 ORDERS=200 SECONDS=120 npm run simulate
// The server needs EVAL_HOOKS=true.
import crypto from 'node:crypto';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS || 100);
const ORDERS = Number(process.env.ORDERS || 200);
const SECONDS = Number(process.env.SECONDS || 90);
const near = { lat: 28.6139, lng: 77.209 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stats = { placed: 0, assigned: 0, delivered: 0, lateAccepts: 0, errors: 0, doubleAssigned: 0, overCapacity: 0 };
const owner = new Map(); // orderId -> riderId

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const expectOk = async (promise) => {
  const res = await promise;
  if (res.status >= 300) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const report = (err) => {
  stats.errors += 1;
  if (stats.errors <= 5) console.error('error:', err.message);
};

const actors = await expectOk(call('POST', '/api/eval/actors', null,
  { riders: RIDERS, restaurants: 20, customers: 100, near, rider_capacity: 2 }));

let running = true;

async function driveRider(rider) {
  const position = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
  let carrying = 0;
  const ping = () => {
    position.lat += (Math.random() - 0.5) * 0.001;
    position.lng += (Math.random() - 0.5) * 0.001;
    return expectOk(call('POST', `/api/riders/${rider.id}/location`, rider.token, position)).catch(report);
  };
  await ping();
  const pinger = setInterval(ping, 5000);

  const deliver = async (orderId) => {
    for (const [status, wait] of [['PICKED_UP', 3000], ['DELIVERED', 5000]]) {
      await sleep(wait + Math.random() * 2000);
      await expectOk(call('POST', `/api/orders/${orderId}/status`, rider.token, { status }));
      if (status === 'DELIVERED') { carrying -= 1; stats.delivered += 1; }
    }
  };

  while (running) {
    await sleep(1000 + Math.random() * 1000);
    try {
      const { offers } = await expectOk(call('GET', `/api/riders/${rider.id}/offers`, rider.token));
      for (const offer of offers) {
        const res = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
        if (res.status === 409) { stats.lateAccepts += 1; continue; }
        if (res.status !== 200) throw new Error(`accept ${res.status}`);
        if (owner.has(offer.order_id) && owner.get(offer.order_id) !== rider.id) stats.doubleAssigned += 1;
        owner.set(offer.order_id, rider.id);
        stats.assigned += 1;
        carrying += 1;
        // Ask the server how many orders it thinks this rider holds.
        const route = await expectOk(call('GET', `/api/riders/${rider.id}/route`, rider.token));
        if (new Set(route.stops.map((s) => s.order_id)).size > rider.capacity) stats.overCapacity += 1;
        deliver(offer.order_id).catch(report);
      }
    } catch (err) {
      report(err);
    }
  }
  clearInterval(pinger);
}

async function createOrder(i) {
  const customer = actors.customers[i % actors.customers.length];
  const restaurant = actors.restaurants[i % actors.restaurants.length];
  const order = await expectOk(call('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Thali', qty: 1, price: 180 }] },
    { 'Idempotency-Key': crypto.randomUUID() }));
  stats.placed += 1;

  const raw = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  await expectOk(call('POST', '/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${v1}` }));
  for (const status of ['ACCEPTED', 'READY']) {
    await expectOk(call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status }));
  }
}

const started = Date.now();
const riders = actors.riders.map(driveRider);
const progress = setInterval(() => console.log(JSON.stringify(stats)), 10_000);

const pending = [];
for (let i = 0; i < ORDERS; i += 1) {
  pending.push(createOrder(i).catch(report));
  await sleep((SECONDS * 1000) / ORDERS);
}
await Promise.all(pending);

const deadline = Date.now() + 120_000;
while (stats.delivered < stats.placed && Date.now() < deadline) await sleep(1000);

running = false;
clearInterval(progress);
await Promise.all(riders);
console.log('\nFINAL', { ...stats, seconds: Math.round((Date.now() - started) / 1000) });
process.exit(stats.doubleAssigned || stats.overCapacity || stats.delivered < ORDERS ? 1 : 0);
