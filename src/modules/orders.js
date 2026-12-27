// Order creation (idempotent) and the order state machine.
import crypto from 'node:crypto';
import { one, tx } from '../db.js';
import { fail } from '../errors.js';
import { requireRole, security } from '../auth.js';
import { travelSeconds } from '../geo.js';
import { publish, setRiderOrder, removeRiderOrder } from './locations.js';
import { enqueueDispatch } from './dispatch.js';
import { orderView } from './view.js';

export const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function mayMove(role, from, to) {
  if (to === 'CANCELLED') {
    if (role === 'customer') return from === 'PLACED';
    if (role === 'restaurant') return from === 'PLACED' || from === 'ACCEPTED';
    return role === 'admin';
  }
  if (role === 'admin') return true;
  if (role === 'restaurant') return to === 'ACCEPTED' || to === 'READY';
  if (role === 'rider') return to === 'PICKED_UP' || to === 'DELIVERED';
  return false;
}

export const isParty = (user, order) =>
  user.role === 'admin' ||
  order[{ customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' }[user.role]] === user.id;

export async function findOrder(id, user) {
  const order = await one('SELECT * FROM orders WHERE id = $1', [id]);
  // Someone else's order looks the same as a missing one.
  if (!order || !isParty(user, order)) fail(404, 'ORDER_NOT_FOUND', 'Order not found');
  return order;
}

const TIMESTAMP = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export async function changeStatus(orderId, to, user) {
  const order = await tx(async (db) => {
    const { rows: [current] } = await db.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!current || !isParty(user, current)) fail(404, 'ORDER_NOT_FOUND', 'Order not found');
    const from = current.status;
    if (!TRANSITIONS[from].includes(to)) fail(409, 'ILLEGAL_TRANSITION', `Cannot go from ${from} to ${to}`);
    if (!mayMove(user.role, from, to)) fail(403, 'FORBIDDEN', `A ${user.role} cannot move ${from} to ${to}`);
    if (to === 'ACCEPTED' && current.payment_status !== 'paid') {
      fail(409, 'PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds');
    }
    if (to === 'PICKED_UP' && !current.rider_id) fail(409, 'NO_RIDER', 'No rider is assigned yet');

    const refund = to === 'CANCELLED' && current.payment_status === 'paid';
    const { rows: [updated] } = await db.query(
      `UPDATE orders SET status = $2, ${TIMESTAMP[to]} = now(), payment_status = $3
       WHERE id = $1 RETURNING *`,
      [orderId, to, refund ? 'refund_pending' : current.payment_status]);

    if (to === 'DELIVERED' || to === 'CANCELLED') {
      await db.query(`UPDATE offers SET status = 'cancelled' WHERE order_id = $1 AND status = 'pending'`, [orderId]);
      if (updated.rider_id) await db.query('UPDATE users SET load = load - 1 WHERE id = $1', [updated.rider_id]);
    }
    return updated;
  });

  // Side effects only after the commit.
  if (order.rider_id) {
    if (to === 'PICKED_UP') await setRiderOrder(order);
    if (to === 'DELIVERED' || to === 'CANCELLED') await removeRiderOrder(order.rider_id, order.id);
  }
  if (to === 'READY') await enqueueDispatch(order);
  const view = await orderView(order);
  await publish(order.id, { type: 'status', order: view });
  return view;
}

const point = {
  type: 'object',
  required: ['lat', 'lng'],
  properties: {
    lat: { type: 'number', minimum: -90, maximum: 90 },
    lng: { type: 'number', minimum: -180, maximum: 180 },
  },
};

export default async function orderRoutes(app) {
  const idParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } };

  app.post('/api/orders', {
    onRequest: requireRole('customer'),
    schema: {
      tags: ['orders'],
      security,
      headers: {
        type: 'object',
        required: ['idempotency-key'],
        properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } },
      },
      body: {
        type: 'object',
        required: ['restaurant_id', 'items'],
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', maxLength: 100, default: 'item' },
                qty: { type: 'integer', minimum: 1, maximum: 100, default: 1 },
                price: { type: 'number', minimum: 0, maximum: 100000, default: 100 },
              },
            },
          },
          delivery: { ...point, description: 'Defaults to the customer’s saved location' },
          prep_minutes: { type: 'integer', minimum: 1, maximum: 120, default: 15 },
        },
      },
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    const hash = crypto.createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
    const { restaurant_id: restaurantId, items, prep_minutes: prep } = req.body;

    const restaurant = await one(`SELECT lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`, [restaurantId]);
    if (!restaurant || restaurant.lat === null) fail(422, 'UNKNOWN_RESTAURANT', 'Restaurant not found or has no location');
    const customer = await one('SELECT lat, lng FROM users WHERE id = $1', [req.user.id]);
    const drop = req.body.delivery || customer;
    if (drop?.lat == null) fail(422, 'NO_DELIVERY_LOCATION', 'Send delivery {lat, lng}');

    const total = Math.round(items.reduce((sum, i) => sum + i.qty * i.price, 0) * 100) / 100;
    const promisedSeconds = prep * 60 + 300 + travelSeconds(restaurant, drop);

    // The unique (customer_id, idem_key) constraint makes parallel retries create one row.
    const created = await one(
      `INSERT INTO orders (id, customer_id, restaurant_id, total, items, pickup_lat, pickup_lng,
         drop_lat, drop_lng, idem_key, request_hash, prep_minutes, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now() + make_interval(secs => $13))
       ON CONFLICT (customer_id, idem_key) DO NOTHING RETURNING *`,
      [crypto.randomUUID(), req.user.id, restaurantId, total, JSON.stringify(items),
        restaurant.lat, restaurant.lng, drop.lat, drop.lng, key, hash, prep, promisedSeconds]);
    if (created) return reply.code(201).send(await orderView(created));

    const existing = await one('SELECT * FROM orders WHERE customer_id = $1 AND idem_key = $2', [req.user.id, key]);
    if (existing.request_hash !== hash) {
      fail(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was already used with a different body');
    }
    return reply.code(200).send(await orderView(existing));
  });

  app.get('/api/orders/:id', {
    onRequest: requireRole(),
    schema: { tags: ['orders'], security, params: idParams },
  }, async (req) => orderView(await findOrder(req.params.id, req.user)));

  app.post('/api/orders/:id/status', {
    onRequest: requireRole(),
    schema: {
      tags: ['orders'],
      security,
      params: idParams,
      body: {
        type: 'object',
        required: ['status'],
        properties: { status: { type: 'string', enum: Object.keys(TRANSITIONS) } },
      },
    },
  }, async (req) => changeStatus(req.params.id, req.body.status, req.user));
}
