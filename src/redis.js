import Redis from 'ioredis';
import { config } from './config.js';

// BullMQ requires maxRetriesPerRequest: null on the connections it blocks on.
export const createRedis = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });

export const redis = createRedis();
redis.on('error', (err) => console.error('redis error', err.message));
