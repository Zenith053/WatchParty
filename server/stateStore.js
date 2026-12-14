/**
 * stateStore.js — Redis-primary playback state management (NFR-03)
 *
 * Design Patterns:
 *   - Singleton:      StateStore class with lazy initialization
 *   - State Machine:  Validates playback status transitions via RoomStateMachine
 *
 * Storage:
 *   Primary:  Redis hash  (room:{roomId}:state)
 *   L1 Cache: In-memory Map (µs reads for hot path)
 *
 * Redis is REQUIRED — no graceful degradation.
 *
 * Snapshot shape: { url, position, status, updatedAt }
 *   url       – current video URL (normalised embed)
 *   position  – playback position in seconds (float)
 *   status    – 'playing' | 'paused' | 'ended'
 *   updatedAt – ISO timestamp of last write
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

  constructor() {
    /** @type {Map<string, object>} In-memory L1 cache */
    this.memStore = new Map();

    /** @type {Map<string, RoomStateMachine>} Per-room state machines */
    this.machines = new Map();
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
   * Get or create the state machine for a room.
   * @param {string} roomId
   * @param {string} [initialState='idle']
   * @returns {RoomStateMachine}
   */
  _getMachine(roomId, initialState = 'idle') {
    if (!this.machines.has(roomId)) {
      this.machines.set(roomId, new RoomStateMachine(initialState));
    }
    return this.machines.get(roomId);
  }

  /**
   * Write snapshot to Redis (primary) and L1 cache.
   * Validates state transitions via the RoomStateMachine.
   *
   * @param {string} roomId
   * @param {object} snapshot  Partial or full snapshot; merged with existing.
   */
  async setState(roomId, snapshot) {
    // State Machine validation: if a status change is requested, validate it
    if (snapshot.status) {
      const existing = this.memStore.get(roomId);
      const currentStatus = existing?.status ?? 'idle';
      const machine = this._getMachine(roomId, currentStatus);

      // Sync machine state with stored state (handles edge cases)
      if (machine.state !== currentStatus) {
        try {
          machine.transition(currentStatus);
        } catch {
          // If we can't sync, reset the machine to current state
          this.machines.set(roomId, new RoomStateMachine(
            ['idle', 'paused', 'playing', 'ended'].includes(currentStatus) ? currentStatus : 'idle'
          ));
        }
      }

      // Validate the requested transition
      try {
        machine.transition(snapshot.status);
      } catch (err) {
        console.warn(`[stateStore] ${err.message} — allowing anyway for backward compat`);
        this.machines.set(roomId, new RoomStateMachine(snapshot.status));
      }
    }

    const existing = this.memStore.get(roomId) ?? {};
    const next = { ...existing, ...snapshot, updatedAt: new Date().toISOString() };

    // Write to Redis first (primary)
    const redisData = {};
    for (const [k, v] of Object.entries(next)) {
      redisData[k] = String(v ?? '');
    }
    await redis.hset(this._redisKey(roomId), redisData);
    await redis.expire(this._redisKey(roomId), this.REDIS_TTL);

    // Update L1 cache
    this.memStore.set(roomId, next);

    return next;
  }

  /**
   * Read snapshot — L1 cache first, Redis on miss.
   * @param {string} roomId
   * @returns {object|null}
   */
  async getState(roomId) {
    // Try L1 cache first (µs reads)
    const mem = this.memStore.get(roomId);
    if (mem) return mem;

    // Cache miss → read from Redis (primary)
    const raw = await redis.hgetall(this._redisKey(roomId));
    if (raw && raw.url) {
      const snap = {
        url: raw.url,
        position: parseFloat(raw.position ?? 0),
        status: raw.status ?? 'paused',
        updatedAt: raw.updatedAt,
      };
      // Populate L1 cache
      this.memStore.set(roomId, snap);
      return snap;
    }

    return null;
  }

  /**
   * Remove state for a room (called when room is deleted / expired).
   */
  async deleteState(roomId) {
    this.memStore.delete(roomId);
    this.machines.delete(roomId);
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
