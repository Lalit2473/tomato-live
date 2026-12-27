// Signed webhook from the mock payment provider.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { tx } from '../db.js';
import { fail } from '../errors.js';
import { publish } from './locations.js';
import { orderView } from './view.js';

const TOLERANCE_S = 300;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const sign = (rawBody, t, secret = config.webhookSecret) =>
  `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;

function verify(rawBody, header) {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header || '');
  if (!match) fail(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature');
  const [, t, v1] = match;
  const expected = sign(rawBody, t).split('v1=')[1];
  if (!crypto.timingSafeEqual(Buffer.from(v1.toLowerCase()), Buffer.from(expected))) {
    fail(401, 'INVALID_SIGNATURE', 'Signature does not match');
  }
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_S) {
    fail(401, 'STALE_SIGNATURE', 'Timestamp is outside the 5 minute window');
  }
  return expected;
}

export default async function paymentRoutes(app) {
  // The HMAC covers the exact bytes sent, so keep the body as a string in this plugin.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => done(null, body));

  app.post('/api/payments/webhook', { schema: { tags: ['payments'] } }, async (req) => {
    const raw = typeof req.body === 'string' ? req.body : '';
    const signature = verify(raw, req.headers['x-signature']);
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      fail(400, 'VALIDATION_ERROR', 'Body is not valid JSON');
    }
    if (typeof event?.id !== 'string' || typeof event.type !== 'string') {
      fail(400, 'VALIDATION_ERROR', 'id and type are required');
    }
    if (event.type !== 'payment.succeeded') return { received: true, ignored: true };
    const { order_id: orderId, amount } = event.data || {};
    if (!UUID.test(orderId) || typeof amount !== 'number') {
      fail(400, 'VALIDATION_ERROR', 'data.order_id and data.amount are required');
    }

    // Everything is one transaction: if it fails, the provider can safely retry.
    const result = await tx(async (db) => {
      const fresh = await db.query(
        'INSERT INTO webhook_signatures (signature) VALUES ($1) ON CONFLICT DO NOTHING', [signature]);
      if (!fresh.rowCount) fail(409, 'REPLAYED_WEBHOOK', 'This exact request was already processed');
      const first = await db.query(
        'INSERT INTO payment_events (id, order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [event.id, orderId]);
      if (!first.rowCount) return { duplicate: true };

      const { rows: [order] } = await db.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found');
      if (amount !== order.total) fail(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
      if (order.payment_status !== 'pending') return { duplicate: true };
      const { rows: [updated] } = await db.query(
        'UPDATE orders SET payment_status = $2, paid_at = now() WHERE id = $1 RETURNING *',
        [orderId, order.status === 'CANCELLED' ? 'refund_pending' : 'paid']);
      return { order: updated };
    });

    if (result.order) {
      await publish(result.order.id, { type: 'status', order: await orderView(result.order) });
    }
    return { received: true, duplicate: Boolean(result.duplicate) };
  });
}
