import Fastify from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import { migrate, pool } from './db.js';
import { redis } from './redis.js';
import { registerErrorHandling } from './errors.js';
import userRoutes, { seedAdmin } from './modules/users.js';
import orderRoutes from './modules/orders.js';
import riderRoutes from './modules/riders.js';
import trackingRoutes from './modules/tracking.js';
import paymentRoutes from './modules/payments.js';
import supportRoutes from './modules/support.js';
import { startDispatch, stopDispatch, recover } from './modules/dispatch.js';
import { sweepOffline } from './modules/locations.js';

export async function buildApp() {
  await migrate();
  await seedAdmin();
  startDispatch();

  const app = Fastify({ logger: false });
  registerErrorHandling(app);
  await app.register(cors);
  await app.register(rateLimit, { global: false });
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', version: '1.0.0' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.get('/', { schema: { hide: true } }, (req, reply) => reply.redirect('/docs'));
  // Checks Redis only, so uptime pings do not keep a serverless Postgres awake.
  app.get('/health', async () => ({ ok: (await redis.ping()) === 'PONG' }));

  for (const routes of [userRoutes, orderRoutes, riderRoutes, trackingRoutes, paymentRoutes, supportRoutes]) {
    await app.register(routes);
  }

  await recover();
  const onReconnect = () => recover().catch((err) => console.error('recovery failed', err.message));
  redis.on('ready', onReconnect);
  const sweeper = setInterval(() => sweepOffline().catch(() => {}), 10_000);

  app.addHook('onClose', async () => {
    clearInterval(sweeper);
    redis.off('ready', onReconnect);
    await stopDispatch();
    await pool.end();
    redis.disconnect();
  });
  return app;
}
