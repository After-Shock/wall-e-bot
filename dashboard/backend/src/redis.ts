import { Redis } from 'ioredis';
import { instrumentRedis } from './metrics/instrumentRedis.js';

export const redis = new Redis(
  process.env.REDIS_URL || 'redis://redis:6379',
  { lazyConnect: process.env.NODE_ENV === 'test' },
);

// Measurement ledger: wrap sendCommand once, immediately after construction.
instrumentRedis(redis);

// Avoid unhandled emitter noise if Redis is temporarily unavailable.
redis.on('error', () => {});
