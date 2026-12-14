/**
 * ChatService.js — Redis-backed per-room chat history (FR-10)
 *
 * Chat history is stored in Redis lists for cross-instance access.
 * Redis key: room:{roomId}:chat
 *
 * Operations:
 *   append()     → RPUSH + LTRIM (cap at MAX_HISTORY)
 *   getHistory() → LRANGE 0 -1
 *   clear()      → DEL
 */
'use strict';

const { redis } = require('./RedisClient');

class ChatService {
  /** Maximum messages retained per room. */
  static MAX_HISTORY = 200;

  /**
   * Redis key for a room's chat history list.
   * @param {string} roomId
   * @returns {string}
   */
  _key(roomId) {
    return `room:${roomId}:chat`;
  }

  /**
   * Append a chat message or reaction to room history.
   * Stored in Redis list, capped at MAX_HISTORY.
   *
   * @param {string} roomId
   * @param {object} message  Chat message or reaction object
   */
  async append(roomId, message) {
    const key = this._key(roomId);
    await redis.rpush(key, JSON.stringify(message));
    await redis.ltrim(key, -ChatService.MAX_HISTORY, -1);
    // Set expiry matching room token lifetime (24h)
    await redis.expire(key, 86_400);
  }

  /**
   * Get chat history for a room from Redis.
   * @param {string} roomId
   * @returns {Promise<object[]>}  Array of chat messages (empty if no history)
   */
  async getHistory(roomId) {
    const raw = await redis.lrange(this._key(roomId), 0, -1);
    return raw.map(s => {
      try { return JSON.parse(s); } catch { return null; }
    }).filter(Boolean);
  }

  /**
   * Clear chat history for a room (called on room cleanup).
   * @param {string} roomId
   */
  async clear(roomId) {
    await redis.del(this._key(roomId));
  }

  /**
   * Reset — no-op for Redis-backed store (testing can flush keys).
   */
  async reset() {
    // No-op: individual room cleanup via clear()
  }
}

module.exports = ChatService;
