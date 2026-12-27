import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { fail } from './errors.js';

export const signToken = (user) =>
  jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 32).toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), crypto.scryptSync(password, salt, 32));
}

/** Route hook: require a valid JWT and, if roles are given, one of those roles. */
export const requireRole = (...roles) => async (req) => {
  // EventSource cannot set headers, so the SSE route may pass ?token= instead.
  const token = req.headers.authorization?.replace(/^Bearer /, '') || req.query?.token;
  if (!token) fail(401, 'UNAUTHENTICATED', 'Missing bearer token');
  try {
    const claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: claims.sub, role: claims.role };
  } catch {
    fail(401, 'UNAUTHENTICATED', 'Invalid or expired token');
  }
  if (roles.length && !roles.includes(req.user.role)) {
    fail(403, 'FORBIDDEN', `Requires role: ${roles.join(' or ')}`);
  }
};

export const security = [{ bearerAuth: [] }];
