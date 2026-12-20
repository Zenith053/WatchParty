/**
 * syncService.js — WebSocket hub for a room (Mediator + Command + Observer patterns)
 *
 * Design Patterns Applied:
 *   - Command:   Each message type is a discrete Command object (see commands/).
 *                 The hub dispatches via CommandRegistry — no if/else chain.
 *   - Observer:  Events are emitted on the RoomEventBus for decoupled consumers
 *                 (logging, analytics, future modules).
 *   - Mediator:  This module mediates all room communication. Per-room state
 *                 is managed via RoomManager and ChatService (extracted classes).
 *
 * Scalability: RoomManager uses Redis for state + Pub/Sub for cross-instance
 *              broadcast. ChatService uses Redis lists. All member operations
 *              are async.
 *
 * FR-02 Playback Sync:   host PLAY/PAUSE/SEEK → broadcast to all guests (≤1 s, NFR-01)
 * FR-03 Late-Join:       CATCHUP snapshot sent immediately on JOIN
 * FR-04 Host/Guest:      non-host commands are rejected (via Command.validate())
 * FR-05 Vote-to-Watch:   QUEUE_ADD/UPVOTE/REMOVE → broadcast updated queue
 * FR-06 Skip Vote:       SKIP_VOTE → majority check → auto-play next from queue
 * FR-07 Host Migration:  host dropout → oldest guest promoted within 3 s (NFR-03)
 * FR-08 Display Names:   SET_NAME → update display name mid-session
 * FR-10 Live Chat:       CHAT_MSG/CHAT_REACTION → real-time text + emoji
 *
 * Message envelope (JSON):
 *   Client → Server:
 *     { type: 'JOIN',   roomId, userId, role }
 *     { type: 'PLAY',   position }
 *     { type: 'PAUSE',  position }
 *     { type: 'SEEK',   position }
 *     { type: 'LOAD',   url }          — host loads a new video URL
 *     { type: 'GRANT_COHOST', targetUserId }
 *     { type: 'QUEUE_ADD',    url }     — any member nominates a video
 *     { type: 'QUEUE_UPVOTE', queueId } — any member upvotes
 *     { type: 'QUEUE_REMOVE', queueId } — host only
 *     { type: 'SKIP_VOTE' }            — any member votes to skip
 *     { type: 'VIDEO_ENDED' }          — client signals video finished
 *     { type: 'CHAT_MSG',    text }     — FR-10: send a chat message
 *     { type: 'CHAT_REACTION', emoji }  — FR-10: send an emoji reaction
 *     { type: 'SET_NAME',   displayName } — FR-08: change display name
 *     { type: 'SYNC_REQUEST' }          — member asks server for canonical room timestamp
 *     { type: 'SYNC_RESPONSE', requestedBy } — legacy host response path; server ignores host time
 *
 *   Server → Client:
 *     { type: 'PLAY',         position }
 *     { type: 'STATE',        url, effectivePosition, status, version }  (every 5 s)
 *     { type: 'PAUSE',        position }
 *     { type: 'SEEK',         position }
 *     { type: 'LOAD',         url }
 *     { type: 'CATCHUP',      position, status, url }
 *     { type: 'HOST_PROMOTED', userId }   — sent to newly promoted host
 *     { type: 'MEMBER_LIST',   members }
 *     { type: 'QUEUE_UPDATE',  queue }    — full queue list broadcast
 *     { type: 'SKIP_STATUS',   count, needed } — skip vote progress
 *     { type: 'CHAT_MSG',     userId, displayName, text, timestamp }
 *     { type: 'CHAT_REACTION', userId, displayName, emoji, timestamp }
 *     { type: 'CHAT_HISTORY', messages } — sent on JOIN for late joiners
 *     { type: 'SYNC_RESPONSE', source:'server', position, status } — canonical sync response
 *     { type: 'ERROR',         message }
 */
'use strict';

const { setState, getState, buildPlaybackClock } = require('./stateStore');
const { promoteToHost }       = require('./roomService');
const { getQueue, popTopEntry, clearSkipVotes } = require('./queueService');
const { normaliseUrl }        = require('./urlUtils');
const CommandRegistry         = require('./commands/CommandRegistry');
const { eventBus }            = require('./eventBus');
const RoomManager             = require('./RoomManager');
const RoomMember              = require('./RoomMember');
const ChatService             = require('./ChatService');

// ── Extracted services (Redis-backed for horizontal scaling) ──

const roomManager = new RoomManager();
const chatService = new ChatService();

const HOST_MIGRATION_DELAY_MS = 2_500; // promote within 3 s (NFR-03)
const RESYNC_INTERVAL_MS = 5_000;      // longest a client stays wrong after a lost message

/**
 * RESET function ONLY for testing purposes to avoid cross-test state leakage.
 */
async function _resetSyncService() {
  await roomManager.reset();
  await chatService.reset();
}

// ── Queue & Skip Helpers ──────────────────────────────────────────────────

/**
 * Broadcast the current queue list to all room members (FR-05).
 */
async function broadcastQueue(roomId) {
  try {
    const queue = await getQueue(roomId);
    await roomManager.broadcast(roomId, { type: 'QUEUE_UPDATE', queue });
  } catch (err) {
    console.error('[sync] broadcastQueue error:', err.message);
  }
}

/**
 * Broadcast skip vote status to all room members (FR-06).
 */
async function broadcastSkipStatus(roomId, count) {
  const totalMembers = await roomManager.getMemberCount(roomId);
  const needed = Math.floor(totalMembers / 2) + 1;
  await roomManager.broadcast(roomId, { type: 'SKIP_STATUS', count, needed });
}

/**
 * Auto-play the next video from the queue (FR-05).
 * Called when current video ends or skip majority is reached (FR-06).
 */
async function playNextFromQueue(roomId) {
  try {
    const entry = await popTopEntry(roomId);
    if (!entry) {
      await roomManager.broadcast(roomId, { type: 'QUEUE_EMPTY' });
      return;
    }

    const url = normaliseUrl(entry.url) || entry.url;
    const { version } = await setState(roomId, { url, position: 0, status: 'playing' });
    await clearSkipVotes(roomId);

    await roomManager.broadcast(roomId, { type: 'LOAD', url, version });
    // Auto-play after a brief delay for iframe load
    setTimeout(async () => {
      await roomManager.broadcast(roomId, { type: 'PLAY', position: 0, version });
    }, 500);

    await broadcastQueue(roomId);
    await broadcastSkipStatus(roomId, 0);

    eventBus.emitRoom(roomId, 'queue:auto_play', { url });
    console.log(`[sync] Auto-playing next from queue in room ${roomId}: ${url}`);
  } catch (err) {
    console.error('[sync] playNextFromQueue error:', err.message);
  }
}

// ── Resync (repairs lost Pub/Sub messages) ─────────────────────────────────

let resyncing = false;

/**
 * Send every local client the current state of its room, read fresh from Redis.
 * Pub/Sub can lose a PLAY or PAUSE, but the change itself is always saved first.
 * This goes straight to our own clients, so a Pub/Sub problem can't break it.
 */
async function resyncLocalRooms() {
  if (resyncing) return; // the last run is still waiting for Redis
  resyncing = true;
  try {
    await Promise.all(roomManager.localRoomIds().map(async (roomId) => {
      const snap = await getState(roomId);
      if (snap?.url) roomManager.sendToLocalClients(roomId, { type: 'STATE', ...buildPlaybackClock(snap) });
    }));
  } catch (err) {
    console.error('[sync] resync failed, will try again:', err.message);
  } finally {
    resyncing = false;
  }
}

/** Resync on a timer, and at once when the Pub/Sub connection comes back. */
function startResync() {
  setInterval(resyncLocalRooms, RESYNC_INTERVAL_MS).unref();
  roomManager.onSubscriberReady(resyncLocalRooms);
}

// ── Host Migration (FR-07 / NFR-03) ────────────────────────────────────────

function scheduleHostMigration(roomId, _departedUserId) {
  setTimeout(async () => {
    const members = await roomManager.getMembers(roomId);
    if (!members || members.size === 0) return;

    // Still no host? Pick the longest-connected guest.
    const hasHost = [...members.values()].some(m => m.role === 'host');
    if (hasHost) return;

    const oldest = [...members.values()].reduce((a, b) =>
      a.joinedAt < b.joinedAt ? a : b
    );

    // Update role in Redis
    await roomManager.setRole(roomId, oldest.userId, 'host');

    try {
      await promoteToHost(roomId, oldest.userId);
    } catch {
      // DB might be unavailable; Redis promotion still works
    }

    // Send HOST_PROMOTED to the new host (via their local WS if on this instance)
    roomManager.sendToMember(roomId, oldest.userId, { type: 'HOST_PROMOTED', userId: oldest.userId });
    await roomManager.broadcastMemberList(roomId);

    eventBus.emitRoom(roomId, 'room:host_migrated', { newHostId: oldest.userId });
    console.log(`[sync] Host migrated to ${oldest.userId} in room ${roomId}`);
  }, HOST_MIGRATION_DELAY_MS);
}

// ── Observer Pattern: Register global event listeners ──────────────────────

eventBus.on('playback:play',  (e) => console.log(`[event] PLAY  room=${e.roomId} pos=${e.position}`));
eventBus.on('playback:pause', (e) => console.log(`[event] PAUSE room=${e.roomId} pos=${e.position}`));
eventBus.on('playback:seek',  (e) => console.log(`[event] SEEK  room=${e.roomId} pos=${e.position}`));
eventBus.on('playback:load',  (e) => console.log(`[event] LOAD  room=${e.roomId}`));
eventBus.on('queue:add',      (e) => console.log(`[event] QUEUE_ADD room=${e.roomId}`));
eventBus.on('chat:message',   (e) => console.log(`[event] CHAT  room=${e.roomId}`));

// ── WebSocket upgrade handler ──────────────────────────────────────────────

/**
 * Called by index.js on each 'upgrade' event that passes gateway checks.
 * Uses Command Pattern: parses message → looks up CommandRegistry → validate → execute.
 *
 * @param {import('ws')} ws
 * @param {object} _req  The raw HTTP upgrade request (for IP logging)
 */
function handleConnection(ws, _req) {
  console.log('[sync] handleConnection called! ws readyState:', ws.readyState);
  let roomId   = null;
  let userId   = null;
  let userRole = 'guest';

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch {
      roomManager.send(ws, { type: 'ERROR', message: 'Invalid JSON' });
      return;
    }

    // ── JOIN — handled directly (connection setup, not a repeatable command) ──
    if (msg.type === 'JOIN') {
      roomId   = msg.roomId;
      userId   = msg.userId;
      userRole = msg.role ?? 'guest';

      // NFR-04: Enforce max members per room
      const maxMembers = parseInt(process.env.WP_MAX_MEMBERS_PER_ROOM ?? '10', 10);
      const currentCount = await roomManager.getMemberCount(roomId);
      const existingMember = await roomManager.getMember(roomId, userId);
      if (currentCount >= maxMembers && !existingMember) {
        roomManager.send(ws, { type: 'ERROR', message: `Room is full (max ${maxMembers} users)` });
        ws.close();
        return;
      }

      const member = new RoomMember({
        ws, userId, role: userRole,
        displayName: msg.displayName ?? 'Guest',
      });
      await roomManager.addMember(roomId, member);

      // FR-03 Late-Join Catch-up: send current playback state immediately
      const snap = await getState(roomId);
      if (snap) {
        const clock = buildPlaybackClock(snap);
        roomManager.send(ws, {
          type: 'CATCHUP',
          url:      clock.url      ?? null,
          ...clock,
        });
      }

      await roomManager.broadcastMemberList(roomId);

      // Send current queue to the new joiner (FR-05)
      try {
        const queue = await getQueue(roomId);
        roomManager.send(ws, { type: 'QUEUE_UPDATE', queue });
      } catch { /* DB unavailable */ }

      // FR-10: Send chat history to late joiner
      const history = await chatService.getHistory(roomId);
      if (history.length > 0) {
        roomManager.send(ws, { type: 'CHAT_HISTORY', messages: history });
      }

      eventBus.emitRoom(roomId, 'room:join', { userId, role: userRole });
      console.log(`[sync] ${userId} (${userRole}) joined room ${roomId}`);
      return;
    }

    // All subsequent messages require a JOIN first
    if (!roomId || !userId) {
      roomManager.send(ws, { type: 'ERROR', message: 'Must JOIN first' });
      return;
    }

    const member = await roomManager.getMember(roomId, userId);
    if (member) userRole = member.role; // keep in sync with any promotions

    // ── Command Pattern: Dispatch via Registry ──────────────────────────────
    const CommandClass = CommandRegistry.get(msg.type);
    if (!CommandClass) {
      roomManager.send(ws, { type: 'ERROR', message: `Unknown message type: ${msg.type}` });
      return;
    }

    // Build the execution context for this command
    const context = {
      roomId,
      userId,
      userRole,
      ws,
      // Extracted services (Redis-backed)
      roomManager,
      chatService,
      eventBus,
      // Convenience operations scoped to current room/user
      getMember:           async (uid) => await roomManager.getMember(roomId, uid ?? userId),
      getMemberCount:      async ()    => await roomManager.getMemberCount(roomId),
      // Communication helpers
      send:                (obj) => roomManager.send(ws, obj),
      broadcast:           async (obj, exclude) => await roomManager.broadcast(roomId, obj, exclude),
      broadcastMemberList: async ()    => await roomManager.broadcastMemberList(roomId),
      broadcastQueue:      async ()    => await broadcastQueue(roomId),
      broadcastSkipStatus: async (cnt) => await broadcastSkipStatus(roomId, cnt),
      playNextFromQueue:   async ()    => await playNextFromQueue(roomId),
    };

    const cmd = new CommandClass(context);

    // Validate
    const validation = cmd.validate(msg);
    if (!validation.valid) {
      roomManager.send(ws, { type: 'ERROR', message: validation.error });
      return;
    }

    // Execute
    try {
      await cmd.execute(msg);
    } catch (err) {
      console.error(`[sync] Command ${msg.type} error:`, err.message);
      roomManager.send(ws, { type: 'ERROR', message: `Failed to process ${msg.type}` });
    }

  });

  ws.on('close', async () => {
    if (!roomId || !userId) return;

    const departed = await roomManager.removeMember(roomId, userId);

    const empty = await roomManager.isEmpty(roomId);
    if (empty) {
      await roomManager.deleteRoom(roomId);
      await chatService.clear(roomId); // FR-10: clean up chat history
      eventBus.teardownRoom(roomId); // Observer cleanup
      console.log(`[sync] Room ${roomId} empty — cleaned up`);
      return;
    }

    // FR-07: if departed member was the host, trigger migration
    if (departed?.role === 'host') {
      scheduleHostMigration(roomId, userId);
    }

    await roomManager.broadcastMemberList(roomId);
    eventBus.emitRoom(roomId, 'room:leave', { userId });
    console.log(`[sync] ${userId} left room ${roomId}`);
  });

  ws.on('error', (err) => {
    console.error('[sync] ws error:', err.message);
  });
}

module.exports = { handleConnection, startResync, _resetSyncService };
