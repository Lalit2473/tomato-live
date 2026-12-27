// Dispatch worker. Every guarantee comes from Postgres row locks, always taken in the
// same order (order row, then rider row) so two transactions cannot deadlock.
import crypto from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { config } from '../config.js';
import { createRedis } from '../redis.js';
import { query, one, tx } from '../db.js';
import { fail } from '../errors.js';
import { distanceKm } from '../geo.js';
import { nearestRiders, setRiderOrder, publish } from './locations.js';
import { orderView } from './view.js';

let queue;
let worker;

const pickupOf = (order) => ({ lat: order.pickup_lat, lng: order.pickup_lng });

export const enqueueDispatch = (order, delay = 0) =>
  queue.add('dispatch', { orderId: order.id, pickup: pickupOf(order) }, { delay });

export function startDispatch() {
  queue = new Queue('dispatch', {
    connection: createRedis(),
    streams: { events: { maxLen: 100 } }, // keeps memory low on a small Redis
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: 50,
      attempts: 5,
      backoff: { type: 'exponential', delay: 500 },
    },
  });
  worker = new Worker('dispatch', (job) => dispatchOrder(job.data.orderId, job.data.pickup), {
    connection: createRedis(),
    concurrency: 8,
  });
  worker.on('failed', (job, err) => console.error('dispatch failed', job?.data, err.message));
}

export async function stopDispatch() {
  await worker?.close();
  await queue?.close();
}

/**
 * Batching and ranking: lower score is better. A rider already heading to the same
 * pickup area with a nearby drop gets a bonus; an unrelated second order a penalty.
 */
async function rankRiders(order, nearby) {
  if (!nearby.length) return [];
  const { rows } = await query(
    `SELECT u.id, u.load, u.capacity,
       (SELECT count(*)::int FROM offers f WHERE f.rider_id = u.id AND f.status = 'pending'
          AND f.expires_at > clock_timestamp()) AS pending,
       (SELECT json_agg(o) FROM orders o WHERE o.rider_id = u.id AND o.status = 'READY') AS waiting
     FROM users u WHERE u.id = ANY($1::uuid[]) AND u.role = 'rider'`,
    [nearby.map((r) => r.id)]);
  const state = new Map(rows.map((r) => [r.id, r]));

  return nearby
    .filter((r) => {
      const s = state.get(r.id);
      return s && s.load + s.pending < s.capacity;
    })
    .map((r) => {
      const s = state.get(r.id);
      if (!s.load) return { ...r, score: r.km };
      const compatible = s.waiting?.some((w) =>
        distanceKm({ lat: w.pickup_lat, lng: w.pickup_lng },
          { lat: order.pickup_lat, lng: order.pickup_lng }) < 0.5 &&
        distanceKm({ lat: w.drop_lat, lng: w.drop_lng },
          { lat: order.drop_lat, lng: order.drop_lng }) < 1.5);
      return { ...r, score: r.km + (compatible ? -1 : 1.5) };
    })
    .sort((a, b) => a.score - b.score);
}

/** Idempotent: safe to run any number of times, concurrently, for the same order. */
export async function dispatchOrder(orderId, pickup) {
  // With no rider online nearby, wait using Redis only so an idle database can sleep.
  const nearby = await nearestRiders(pickup.lat, pickup.lng);
  if (!nearby.length) {
    await queue.add('dispatch', { orderId, pickup }, { delay: config.retryMs });
    return;
  }
  const snapshot = await one('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!snapshot || snapshot.status !== 'READY' || snapshot.rider_id) return;
  const ranked = await rankRiders(snapshot, nearby);

  const outcome = await tx(async (db) => {
    const { rows: [order] } = await db.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (order.status !== 'READY' || order.rider_id) return 'done';

    await db.query(
      `UPDATE offers SET status = 'expired'
       WHERE order_id = $1 AND status = 'pending' AND expires_at <= clock_timestamp()`, [orderId]);
    const live = await db.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'pending'`, [orderId]);
    if (live.rowCount) return 'waiting';

    const tried = await db.query(
      `SELECT rider_id FROM offers WHERE order_id = $1
       AND created_at > clock_timestamp() - make_interval(secs => $2)`,
      [orderId, config.reofferAfterMs / 1000]);
    const skip = new Set(tried.rows.map((r) => r.rider_id));

    for (const candidate of ranked) {
      if (skip.has(candidate.id)) continue;
      // SKIP LOCKED: if another dispatcher holds this rider, move on instead of waiting.
      const { rows: [rider] } = await db.query(
        'SELECT id, load, capacity FROM users WHERE id = $1 FOR UPDATE SKIP LOCKED', [candidate.id]);
      if (!rider) continue;
      // Re-count under the lock. Outstanding offers reserve capacity.
      const { rows: [{ pending }] } = await db.query(
        `SELECT count(*)::int AS pending FROM offers
         WHERE rider_id = $1 AND status = 'pending' AND expires_at > clock_timestamp()`, [rider.id]);
      if (rider.load + pending >= rider.capacity) continue;
      await db.query(
        `INSERT INTO offers (id, order_id, rider_id, expires_at, created_at)
         VALUES ($1, $2, $3, clock_timestamp() + make_interval(secs => $4), clock_timestamp())`,
        [crypto.randomUUID(), orderId, rider.id, config.offerTtlMs / 1000]);
      return 'offered';
    }
    return 'nobody';
  });

  // Come back after the offer expires, or shortly if nobody was available.
  if (outcome === 'offered') await enqueueDispatch(snapshot, config.offerTtlMs + 500);
  if (outcome === 'nobody') await enqueueDispatch(snapshot, config.retryMs);
}

export async function acceptOffer(riderId, offerId) {
  const found = await one('SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
  if (!found || found.rider_id !== riderId) fail(404, 'OFFER_NOT_FOUND', 'No such offer for this rider');

  const { order, changed } = await tx(async (db) => {
    const lock = async (sql, id) => (await db.query(sql, [id])).rows[0];
    const current = await lock('SELECT * FROM orders WHERE id = $1 FOR UPDATE', found.order_id);
    const rider = await lock('SELECT load, capacity FROM users WHERE id = $1 FOR UPDATE', riderId);
    const offer = await lock(
      `SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1 FOR UPDATE`, offerId);

    // A retried accept from the winner succeeds again without changing anything.
    if (offer.status === 'accepted' && current.rider_id === riderId) return { order: current, changed: false };
    if (offer.status !== 'pending' || offer.late) fail(409, 'OFFER_EXPIRED', 'This offer is no longer open');
    if (current.status !== 'READY' || current.rider_id) fail(409, 'ORDER_UNAVAILABLE', 'Order is not available');
    if (rider.load >= rider.capacity) fail(409, 'CAPACITY_EXCEEDED', 'Rider is at capacity');

    await db.query(`UPDATE offers SET status = 'accepted' WHERE id = $1`, [offerId]);
    await db.query('UPDATE users SET load = load + 1 WHERE id = $1', [riderId]);
    const { rows: [updated] } = await db.query(
      'UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1 RETURNING *', [current.id, riderId]);
    return { order: updated, changed: true };
  });

  if (changed) {
    await setRiderOrder(order);
    await publish(order.id, { type: 'status', order: await orderView(order) });
  }
  return orderView(order);
}

/** After a restart the queue and Redis may be empty: rebuild both from Postgres. */
export async function recover() {
  const { rows } = await query(`SELECT * FROM orders WHERE status IN ('READY','PICKED_UP')`);
  for (const order of rows) {
    if (order.rider_id) await setRiderOrder(order);
    else await enqueueDispatch(order);
  }
}
