/**
 * RedisClient.js — Shared Redis singleton (REQUIRED dependency)
 *
 * All modules that need Redis import from here instead of creating
 * their own ioredis instances. This ensures:
 *   - Single connection pool
 *   - Consistent config
 *   - Hard failure on startup if Redis is unreachable
 *
 * Exports:
 *   redis         — main client (commands: GET/SET/HSET/HDEL/etc.)
 *   createSub()   — factory for Pub/Sub subscriber clients
 *   ensureReady()  — async check that Redis is connected (called at startup)
 */
'use strict';

const Redis = require('ioredis');

const REDIS_URL = process.env.WP_REDIS_URL || 'redis://localhost:6379';

// ── Main client (for commands) ────────────────────────────────────────────

const redis = new Redis(REDIS_URL, {
  maxRetriesPerRequest: 3,
  retryStrategy(times) {
    if (times > 5) {
      console.error('[RedisClient] Max retries reached — giving up');
      return null;
    }
    return Math.min(times * 500, 3000);
  },
  connectTimeout: 5000,
  lazyConnect: false,
});

redis.on('connect', () => {
  console.log('[RedisClient] Connected to Redis');
});

redis.on('error', (err) => {
  console.error('[RedisClient] Redis error:', err.message);
});

// ── Subscriber factory (Pub/Sub needs a dedicated connection) ─────────────

/**
 * Create a new Redis client dedicated to Pub/Sub subscriptions.
 * Each subscriber needs its own connection because a subscribed client
 * cannot execute normal commands.
 * @returns {Redis}
 */
function createSub() {
  const sub = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
      if (times > 5) return null;
      return Math.min(times * 500, 3000);
    },
    connectTimeout: 5000,
    lazyConnect: false,
  });
  return sub;
}

// ── Startup check ─────────────────────────────────────────────────────────

/**
 * Verify Redis is reachable. Call during server boot — fail fast if not.
 * @returns {Promise<void>}
 * @throws {Error} if Redis PING fails
 */
async function ensureReady() {
  const pong = await redis.ping();
  if (pong !== 'PONG') {
    throw new Error(`[RedisClient] Unexpected PING response: ${pong}`);
  }
  console.log('[RedisClient] Redis is ready (PING → PONG)');
}

module.exports = { redis, createSub, ensureReady };
