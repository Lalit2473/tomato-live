import pg from 'pg';
import { config } from './config.js';

// NUMERIC comes back as a string by default; order totals are small enough for Number.
pg.types.setTypeParser(1700, Number);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
pool.on('error', (err) => console.error('idle postgres connection error', err.message));

export const query = (text, params) => pool.query(text, params);
export const one = async (text, params) => (await pool.query(text, params)).rows[0];

/** Runs fn inside a transaction on a single connection. */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE,
  password_hash text,
  lat double precision,
  lng double precision,
  capacity int NOT NULL DEFAULT 0,
  load int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rider_capacity CHECK (load >= 0 AND load <= capacity)
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  rider_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'pending',
  total numeric(12,2) NOT NULL,
  items jsonb NOT NULL,
  pickup_lat double precision NOT NULL,
  pickup_lng double precision NOT NULL,
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  idem_key text NOT NULL,
  request_hash text NOT NULL,
  prep_minutes int NOT NULL,
  promised_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  accepted_at timestamptz,
  ready_at timestamptz,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  UNIQUE (customer_id, idem_key)
);
CREATE INDEX IF NOT EXISTS orders_rider ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','expired','cancelled')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- The database itself refuses a second live offer or a second accepted offer for one order.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers (order_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer ON offers (order_id) WHERE status = 'accepted';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);
CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS webhook_signatures (
  signature text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
`;

export const migrate = () => pool.query(schema);
