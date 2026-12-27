// Rider locations live only in Redis: a ping never touches Postgres.
//   riders:geo          GEO set of current positions
//   riders:seen         sorted set of riderId -> last ping time (ms)
//   rider:<id>:orders   hash of the rider's active orders (pickup, drop, picked)
import { redis } from '../redis.js';
import { config } from '../config.js';
import { planRoute } from '../geo.js';

const ordersKey = (riderId) => `rider:${riderId}:orders`;
export const channel = (orderId) => `order:${orderId}`;
export const publish = (orderId, message) => redis.publish(channel(orderId), JSON.stringify(message));

const parseOrders = (hash) => Object.entries(hash).map(([id, v]) => ({ id, ...JSON.parse(v) }));

export async function recordPing(riderId, lat, lng) {
  const results = await redis
    .multi()
    .geoadd('riders:geo', lng, lat, riderId)
    .zadd('riders:seen', Date.now(), riderId)
    .hgetall(ordersKey(riderId))
    .exec();
  const orders = parseOrders(results[2][1]);
  if (!orders.length) return;
  const route = planRoute({ lat, lng }, orders);
  await Promise.all(orders.map((o) => publish(o.id, {
    type: 'location',
    lat,
    lng,
    eta_seconds: route.find((s) => s.order_id === o.id && s.type === 'drop').eta_seconds,
    at: new Date().toISOString(),
  })));
}

/** Online riders within the radius, nearest first. */
export async function nearestRiders(lat, lng, count = 200) {
  const found = await redis.geosearch('riders:geo', 'FROMLONLAT', lng, lat,
    'BYRADIUS', config.radiusKm, 'km', 'ASC', 'COUNT', count, 'WITHDIST');
  if (!found.length) return [];
  const seen = await redis.zmscore('riders:seen', ...found.map((f) => f[0]));
  const cutoff = Date.now() - config.offlineMs;
  return found
    .map(([id, km], i) => ({ id, km: Number(km), seenAt: Number(seen[i]) }))
    .filter((r) => r.seenAt >= cutoff);
}

export async function riderPosition(riderId) {
  const [pos] = await redis.geopos('riders:geo', riderId);
  const seen = await redis.zscore('riders:seen', riderId);
  if (!pos || Number(seen) < Date.now() - config.offlineMs) return null;
  return { lat: Number(pos[1]), lng: Number(pos[0]) };
}

export const riderOrders = async (riderId) => parseOrders(await redis.hgetall(ordersKey(riderId)));

export const setRiderOrder = (order) =>
  redis.hset(ordersKey(order.rider_id), order.id, JSON.stringify({
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    drop: { lat: order.drop_lat, lng: order.drop_lng },
    picked: order.status === 'PICKED_UP',
  }));

export const removeRiderOrder = (riderId, orderId) => redis.hdel(ordersKey(riderId), orderId);

// Lua runs atomically, so a ping cannot slip in between the read and the removal.
const SWEEP = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1000)
if #stale > 0 then
  redis.call('ZREM', KEYS[1], unpack(stale))
  redis.call('ZREM', KEYS[2], unpack(stale))
end
return #stale`;

export const sweepOffline = () =>
  redis.eval(SWEEP, 2, 'riders:seen', 'riders:geo', `(${Date.now() - config.offlineMs}`);
