/**
 * RoomManager.js — Redis-backed room member registry with Pub/Sub broadcast
 *
 * Hybrid approach for horizontal scaling:
 *   - Redis hashes store member METADATA (userId, role, displayName, joinedAt)
 *   - Local Map stores WebSocket REFERENCES (ws objects can't be serialized)
 *   - Redis Pub/Sub enables cross-instance broadcast
 *
 * Redis keys used:
 *   room:{roomId}:members   — Hash: userId → JSON metadata
 *   room:{roomId}:broadcast — Pub/Sub channel for broadcast messages
 *
 * When broadcast() is called, the message is published to Redis Pub/Sub.
 * Every instance subscribed to that room's channel receives it and forwards
 * to its local WebSocket clients.
 */
'use strict';

const { redis, createSub } = require('./RedisClient');
const RoomMember = require('./RoomMember');

const MEMBER_TTL = 86_400; // 24 hours — matches NFR-06 token expiry

class RoomManager {
  constructor() {
    /** @type {Map<string, Map<string, WebSocket>>} roomId → Map<userId, ws> */
    this.localWs = new Map();

    /** @type {Map<string, Function>} roomId → Pub/Sub message handler (for cleanup) */
    this._subscriptions = new Map();

    /** Redis subscriber client (dedicated connection for Pub/Sub) */
    this._sub = createSub();

    // Handle incoming Pub/Sub messages — forward to local WebSocket clients
    this._sub.on('message', (channel, message) => {
      // channel format: room:{roomId}:broadcast
      const parts = channel.split(':');
      const roomId = parts[1];
      const localClients = this.localWs.get(roomId);
      if (!localClients) return;

      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch {
        return;
      }

      const excludeUserId = parsed.__excludeUserId;
      const payload = parsed.__payload;
      if (!payload) return;

      const payloadStr = JSON.stringify(payload);
      for (const [uid, ws] of localClients) {
        if (uid !== excludeUserId && ws.readyState === 1) {
          ws.send(payloadStr);
        }
      }
    });
  }

  // ── Channel Helpers ─────────────────────────────────────────────────────

  _channelKey(roomId) {
    return `room:${roomId}:broadcast`;
  }

  _membersKey(roomId) {
    return `room:${roomId}:members`;
  }

  // ── Pub/Sub Subscription Management ────────────────────────────────────

  /**
   * Subscribe this instance to a room's broadcast channel.
   * Called on first member JOIN for this room on this instance.
   */
  async _subscribeToRoom(roomId) {
    if (this._subscriptions.has(roomId)) return;
    const channel = this._channelKey(roomId);
    await this._sub.subscribe(channel);
    this._subscriptions.set(roomId, true);
  }

  /**
   * Unsubscribe from a room's broadcast channel.
   * Called when the last local member leaves.
   */
  async _unsubscribeFromRoom(roomId) {
    if (!this._subscriptions.has(roomId)) return;
    const channel = this._channelKey(roomId);
    await this._sub.unsubscribe(channel);
    this._subscriptions.delete(roomId);
  }

  // ── Member Lifecycle ──────────────────────────────────────────────────

  /**
   * Add a member to a room.
   * Stores metadata in Redis, keeps WS reference locally.
   * @param {string} roomId
   * @param {RoomMember} member  A RoomMember instance (has .ws, .userId, etc.)
   */
  async addMember(roomId, member) {
    // Subscribe to room's Pub/Sub channel if first local member
    if (!this.localWs.has(roomId)) {
      this.localWs.set(roomId, new Map());
      await this._subscribeToRoom(roomId);
    }

    // Store WS reference locally
    this.localWs.get(roomId).set(member.userId, member.ws);

    // Store metadata in Redis
    const metadata = JSON.stringify({
      userId: member.userId,
      role: member.role,
      displayName: member.displayName,
      joinedAt: member.joinedAt,
    });
    await redis.hset(this._membersKey(roomId), member.userId, metadata);
    await redis.expire(this._membersKey(roomId), MEMBER_TTL);
  }

  /**
   * Remove a member from a room.
   * @param {string} roomId
   * @param {string} userId
   * @returns {object|undefined}  The departed member metadata, or undefined
   */
  async removeMember(roomId, userId) {
    // Get metadata from Redis before deleting
    const raw = await redis.hget(this._membersKey(roomId), userId);
    const metadata = raw ? JSON.parse(raw) : undefined;

    // Remove from Redis
    await redis.hdel(this._membersKey(roomId), userId);

    // Remove local WS reference
    const localClients = this.localWs.get(roomId);
    if (localClients) {
      localClients.delete(userId);
      // If no more local members, unsubscribe from Pub/Sub
      if (localClients.size === 0) {
        this.localWs.delete(roomId);
        await this._unsubscribeFromRoom(roomId);
      }
    }

    return metadata;
  }

  /**
   * Get a single member's metadata from Redis.
   * @param {string} roomId
   * @param {string} userId
   * @returns {Promise<object|undefined>}
   */
  async getMember(roomId, userId) {
    const raw = await redis.hget(this._membersKey(roomId), userId);
    if (!raw) return undefined;
    const meta = JSON.parse(raw);
    // Attach local WS if available on this instance
    meta.ws = this.localWs.get(roomId)?.get(userId) ?? null;
    return meta;
  }

  /**
   * Get all members' metadata from Redis.
   * @param {string} roomId
   * @returns {Promise<Map<string, object>>}
   */
  async getMembers(roomId) {
    const all = await redis.hgetall(this._membersKey(roomId));
    const members = new Map();
    for (const [userId, raw] of Object.entries(all)) {
      const meta = JSON.parse(raw);
      meta.ws = this.localWs.get(roomId)?.get(userId) ?? null;
      members.set(userId, meta);
    }
    return members;
  }

  /**
   * Get member count from Redis.
   * @param {string} roomId
   * @returns {Promise<number>}
   */
  async getMemberCount(roomId) {
    return await redis.hlen(this._membersKey(roomId));
  }

  /**
   * Update a member's role in Redis.
   * @param {string} roomId
   * @param {string} userId
   * @param {string} role  'host' | 'co-host' | 'guest'
   */
  async setRole(roomId, userId, role) {
    const raw = await redis.hget(this._membersKey(roomId), userId);
    if (!raw) return;
    const meta = JSON.parse(raw);
    meta.role = role;
    await redis.hset(this._membersKey(roomId), userId, JSON.stringify(meta));
  }

  /**
   * Update a member's display name in Redis.
   * @param {string} roomId
   * @param {string} userId
   * @param {string} displayName
   */
  async setDisplayName(roomId, userId, displayName) {
    const raw = await redis.hget(this._membersKey(roomId), userId);
    if (!raw) return;
    const meta = JSON.parse(raw);
    meta.displayName = displayName.slice(0, 32);
    await redis.hset(this._membersKey(roomId), userId, JSON.stringify(meta));
  }

  // ── Communication ─────────────────────────────────────────────────────

  /**
   * Safe JSON send to a single WebSocket.
   * @param {WebSocket} ws
   * @param {object} obj  Message to send
   */
  send(ws, obj) {
    if (ws && ws.readyState === 1 /* OPEN */) {
      ws.send(JSON.stringify(obj));
    }
  }

  /**
   * Broadcast a message to all room members across ALL instances via Pub/Sub.
   * @param {string} roomId
   * @param {object} obj  Message to broadcast
   * @param {string|null} [excludeUserId]  UserId to exclude
   */
  async broadcast(roomId, obj, excludeUserId = null) {
    const message = JSON.stringify({
      __payload: obj,
      __excludeUserId: excludeUserId,
    });
    await redis.publish(this._channelKey(roomId), message);
  }

  /**
   * Broadcast the current member list to all room members.
   * Fetches from Redis (source of truth) then publishes via Pub/Sub.
   * @param {string} roomId
   */
  async broadcastMemberList(roomId) {
    const all = await redis.hgetall(this._membersKey(roomId));
    const list = Object.values(all).map(raw => {
      const m = JSON.parse(raw);
      return { userId: m.userId, displayName: m.displayName, role: m.role };
    });
    await this.broadcast(roomId, { type: 'MEMBER_LIST', members: list });
  }

  /**
   * Send a message to a specific member on this instance.
   * @param {string} roomId
   * @param {string} userId
   * @param {object} obj  Message to send
   */
  sendToMember(roomId, userId, obj) {
    const ws = this.localWs.get(roomId)?.get(userId);
    if (ws) this.send(ws, obj);
  }

  /** Ids of the rooms that have at least one client on this server. */
  localRoomIds() {
    return [...this.localWs.keys()];
  }

  /** Send to this server's own clients in a room, without going through Pub/Sub. */
  sendToLocalClients(roomId, obj) {
    for (const ws of this.localWs.get(roomId)?.values() ?? []) this.send(ws, obj);
  }

  /** Run a handler each time the Pub/Sub connection is (re)established. */
  onSubscriberReady(handler) {
    this._sub.on('ready', handler);
  }

  // ── Room Lifecycle ────────────────────────────────────────────────────

  /**
   * Check if a room exists in Redis.
   * @param {string} roomId
   * @returns {Promise<boolean>}
   */
  async hasRoom(roomId) {
    const count = await redis.hlen(this._membersKey(roomId));
    return count > 0;
  }

  /**
   * Check if a room has no members.
   * @param {string} roomId
   * @returns {Promise<boolean>}
   */
  async isEmpty(roomId) {
    const count = await redis.hlen(this._membersKey(roomId));
    return count === 0;
  }

  /**
   * Delete a room entirely from Redis and local state.
   * @param {string} roomId
   */
  async deleteRoom(roomId) {
    await redis.del(this._membersKey(roomId));
    this.localWs.delete(roomId);
    await this._unsubscribeFromRoom(roomId);
  }

  /**
   * Reset all rooms (testing only).
   */
  async reset() {
    for (const roomId of this._subscriptions.keys()) {
      await this._unsubscribeFromRoom(roomId);
    }
    this.localWs.clear();
    this._subscriptions.clear();
  }
}

module.exports = RoomManager;
