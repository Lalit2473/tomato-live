// Realtime gateway: Server-Sent Events fed by Redis pub/sub, so it works across instances.
import { createRedis } from '../redis.js';
import { requireRole, security } from '../auth.js';
import { findOrder } from './orders.js';
import { orderView } from './view.js';
import { channel } from './locations.js';

const TERMINAL = ['DELIVERED', 'CANCELLED'];
const listeners = new Map(); // channel -> Set of callbacks
let subscriber;

async function subscribe(name, callback) {
  if (!listeners.has(name)) {
    listeners.set(name, new Set());
    await subscriber.subscribe(name);
  }
  listeners.get(name).add(callback);
  return () => {
    const set = listeners.get(name);
    if (!set) return;
    set.delete(callback);
    if (!set.size) {
      listeners.delete(name);
      subscriber.unsubscribe(name);
    }
  };
}

export default async function trackingRoutes(app) {
  subscriber = createRedis();
  subscriber.on('message', (name, raw) => {
    for (const callback of listeners.get(name) || []) callback(JSON.parse(raw));
  });
  const streams = new Set();
  app.addHook('preClose', async () => streams.forEach((end) => end()));
  app.addHook('onClose', async () => subscriber.disconnect());

  app.get('/api/orders/:id/track', {
    onRequest: requireRole(),
    schema: {
      tags: ['tracking'],
      security,
      description: 'SSE stream. Events: snapshot, status, location. Browsers may pass ?token=<jwt>.',
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
    },
  }, async (req, reply) => {
    await findOrder(req.params.id, req.user); // authorise before opening the stream
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    // Subscribe first, then read, so no update can fall between the two.
    const unsubscribe = await subscribe(channel(req.params.id), ({ type, order, ...location }) => {
      if (type === 'location') return send('location', location);
      send('status', order);
      if (TERMINAL.includes(order.status)) end();
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    function end() {
      clearInterval(heartbeat);
      unsubscribe();
      streams.delete(end);
      res.end();
    }
    streams.add(end);
    req.raw.on('close', end);

    const order = await findOrder(req.params.id, req.user);
    send('snapshot', await orderView(order));
    if (TERMINAL.includes(order.status)) end();
  });
}
