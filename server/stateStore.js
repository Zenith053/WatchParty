/**
 * stateStore.js — Redis-primary playback state management (NFR-03)
 *
 * Design Patterns:
 *   - Singleton:      StateStore class with lazy initialization
 *   - State Machine:  Validates playback status transitions via RoomStateMachine
 *
 * Storage: Redis hash (room:{roomId}:state), and nothing else.
 *   Don't cache this in memory: another server can change it at any time, and
 *   this server would keep answering with the old position.
 *
 * Redis is REQUIRED — no graceful degradation.
 *
 * Snapshot shape: { url, position, status, updatedAt, version }
 *   url       – current video URL (normalised embed)
 *   position  – playback position in seconds (float)
 *   status    – 'playing' | 'paused' | 'ended'
 *   updatedAt – ISO timestamp of last write
 *   version   – goes up on every write, so browsers can ignore older messages
 */
'use strict';

const { redis } = require('./RedisClient');
const { RoomStateMachine } = require('./roomStateMachine');

// ── Singleton StateStore class ────────────────────────────────────────────

class StateStore {
  static #instance = null;

  /**
   * Get the singleton StateStore instance.
   * @returns {StateStore}
   */
  static getInstance() {
    if (!StateStore.#instance) {
      StateStore.#instance = new StateStore();
    }
    return StateStore.#instance;
  }

  /**
   * Reset the singleton (for testing only).
   */
  static resetInstance() {
    StateStore.#instance = null;
  }

  /** Redis key for a room's state hash. */
  _redisKey(roomId) {
    return `room:${roomId}:state`;
  }

  /** TTL matches NFR-06 token expiry. */
  get REDIS_TTL() {
    return 86_400; // 24 h
  }

  /**
   * Turn a Redis hash (all text) into a snapshot with proper types.
   * @param {object} raw
   * @returns {object|null}  null if nothing is stored for the room
   */
  _parse(raw) {
    if (!raw?.updatedAt) return null;
    return {
      url: raw.url || null,
      position: parseFloat(raw.position ?? 0),
      status: raw.status || 'paused',
      updatedAt: raw.updatedAt,
      version: Number(raw.version ?? 0),
    };
  }

  /**
   * Change some fields of a room's state.
   * Only the given fields are written, so a change made by another server
   * (e.g. a new url) is never overwritten with an old value.
   *
   * @param {string} roomId
   * @param {object} changes  Any of { url, position, status }
   * @returns {Promise<object>}  The full snapshot after the change
   */
  async setState(roomId, changes) {
    const key = this._redisKey(roomId);

    // multi() runs these as one unit: no other server's write can land in between.
    const results = await redis.multi()
      .hget(key, 'status')
      .hset(key, { ...changes, updatedAt: new Date().toISOString() })
      // Start from the clock, not from 0: if Redis loses its data, the new versions
      // must still be higher than the ones browsers have already seen.
      .hsetnx(key, 'version', Date.now())
      .hincrby(key, 'version', 1)
      .expire(key, this.REDIS_TTL)
      .hgetall(key)
      .exec();

    const failed = results.find(([err]) => err);
    if (failed) throw failed[0];

    const previousStatus = results[0][1];
    const snapshot = this._parse(results.at(-1)[1]);
    if (changes.status) this._warnIfUnexpected(roomId, previousStatus, changes.status);
    return snapshot;
  }

  /** Log unusual status changes. They are allowed, for backward compatibility. */
  _warnIfUnexpected(roomId, from, to) {
    const machine = new RoomStateMachine(from || 'idle');
    if (!machine.canTransition(to)) {
      console.warn(`[stateStore] Unexpected status change in room ${roomId}: ${machine.state} → ${to}`);
    }
  }

  /**
   * Read a room's current state.
   * @param {string} roomId
   * @returns {Promise<object|null>}
   */
  async getState(roomId) {
    return this._parse(await redis.hgetall(this._redisKey(roomId)));
  }

  /**
   * Remove state for a room (called when room is deleted / expired).
   */
  async deleteState(roomId) {
    await redis.del(this._redisKey(roomId));
  }
}

// ── Module-level exports (backward-compatible with existing code) ─────────

const store = StateStore.getInstance();

function buildPlaybackClock(snapshot, nowMs = Date.now()) {
  if (!snapshot) return null;

  const basePosition = Number(snapshot.position ?? 0);
  const safeBasePosition = Number.isFinite(basePosition) && basePosition >= 0 ? basePosition : 0;
  const status = ['playing', 'paused', 'ended'].includes(snapshot.status) ? snapshot.status : 'paused';
  const updatedAtMs = Date.parse(snapshot.updatedAt ?? '');
  const elapsedSeconds = status === 'playing' && Number.isFinite(updatedAtMs)
    ? Math.max(0, (nowMs - updatedAtMs) / 1000)
    : 0;

  return {
    ...snapshot,
    position: safeBasePosition,
    basePosition: safeBasePosition,
    effectivePosition: safeBasePosition + elapsedSeconds,
    status,
    serverNow: new Date(nowMs).toISOString(),
  };
}

module.exports = {
  setState:    (roomId, snapshot) => store.setState(roomId, snapshot),
  getState:    (roomId)          => store.getState(roomId),
  deleteState: (roomId)          => store.deleteState(roomId),
  buildPlaybackClock,
  StateStore,  // Export class for testing
  /** Returns Redis health status for the deep health check endpoint. */
  _getRedisStatus() {
    // Redis is always required now — check actual connection status
    const status = redis.status;
    return { ok: status === 'ready', mode: status };
  },
};
