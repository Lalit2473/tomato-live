// Register, login, admin seeding, and the evaluation hook that creates test actors.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { one, query } from '../db.js';
import { fail } from '../errors.js';
import { hashPassword, verifyPassword, signToken } from '../auth.js';
import { recordPing } from './locations.js';

const lat = { type: 'number', minimum: -90, maximum: 90 };
const lng = { type: 'number', minimum: -180, maximum: 180 };

export async function createUser({ role, email = null, password, location, capacity }) {
  return one(
    `INSERT INTO users (id, role, email, password_hash, lat, lng, capacity)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, role, capacity`,
    [crypto.randomUUID(), role, email, password ? hashPassword(password) : null,
      location?.lat ?? null, location?.lng ?? null, role === 'rider' ? (capacity ?? 2) : 0]);
}

export async function seedAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  if (await one('SELECT 1 FROM users WHERE email = $1', [config.adminEmail])) return;
  await createUser({ role: 'admin', email: config.adminEmail, password: config.adminPassword });
}

// Spread points randomly within about `km` of a centre.
const around = (c, km) => ({
  lat: c.lat + ((Math.random() - 0.5) * 2 * km) / 111,
  lng: c.lng + ((Math.random() - 0.5) * 2 * km) / (111 * Math.cos((c.lat * Math.PI) / 180)),
});

export default async function userRoutes(app) {
  const limit = { rateLimit: { max: 20, timeWindow: '1 minute' } };
  const credentials = {
    email: { type: 'string', format: 'email' },
    password: { type: 'string', minLength: 8, maxLength: 100 },
  };

  app.post('/api/auth/register', {
    config: limit,
    schema: {
      tags: ['auth'],
      body: {
        type: 'object',
        required: ['role', 'email', 'password'],
        properties: {
          ...credentials,
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
          location: { type: 'object', required: ['lat', 'lng'], properties: { lat, lng } },
          capacity: { type: 'integer', minimum: 1, maximum: 5 },
        },
      },
    },
  }, async (req, reply) => {
    try {
      const user = await createUser(req.body);
      return reply.code(201).send({ id: user.id, role: user.role, token: signToken(user) });
    } catch (err) {
      if (err.code === '23505') fail(409, 'EMAIL_TAKEN', 'Email already registered');
      throw err;
    }
  });

  app.post('/api/auth/login', {
    config: limit,
    schema: { tags: ['auth'], body: { type: 'object', required: ['email', 'password'], properties: credentials } },
  }, async (req) => {
    const user = await one('SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email]);
    if (!user || !verifyPassword(req.body.password, user.password_hash)) {
      fail(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    }
    return { id: user.id, role: user.role, token: signToken(user) };
  });

  if (!config.evalHooks) return;

  const count = { type: 'integer', minimum: 0, maximum: 1000, default: 0 };
  app.post('/api/eval/actors', {
    schema: {
      tags: ['eval'],
      body: {
        type: 'object',
        required: ['near'],
        properties: {
          riders: count, restaurants: count, customers: count,
          near: { type: 'object', required: ['lat', 'lng'], properties: { lat, lng } },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 5, default: 2 },
        },
      },
    },
  }, async (req) => {
    const { near, rider_capacity: capacity } = req.body;
    const make = async (role, n, km) => {
      const rows = Array.from({ length: n }, () => ({ id: crypto.randomUUID(), ...around(near, km) }));
      await query(
        `INSERT INTO users (id, role, lat, lng, capacity)
         SELECT id, $2, lat, lng, $3 FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, lat float8, lng float8)`,
        [JSON.stringify(rows), role, role === 'rider' ? capacity : 0]);
      return rows.map((r) => ({ ...r, token: signToken({ id: r.id, role }) }));
    };
    const riders = await make('rider', req.body.riders, 1);
    // New riders start online at their spawn point, as if they had just pinged once.
    await Promise.all(riders.map((r) => recordPing(r.id, r.lat, r.lng)));
    const restaurants = await make('restaurant', req.body.restaurants, 1);
    const customers = await make('customer', req.body.customers, 2);
    return {
      riders: riders.map(({ id, token }) => ({ id, token, capacity })),
      restaurants: restaurants.map(({ id, token }) => ({ id, token })),
      customers: customers.map(({ id, token }) => ({ id, token })),
    };
  });
}
