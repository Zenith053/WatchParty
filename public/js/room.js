/**
 * room.js — WebSocket client for the WatchParty room page
 *
 * FR-02: Applies host PLAY/PAUSE/SEEK to the video player (via a player adapter)
 * FR-03: Handles CATCHUP message → seeks to current position on join
 * FR-04: Role-gates controls (host shows controls bar; guest sees message)
 * FR-05: Queue management — add, upvote, remove entries
 * FR-06: Skip vote — majority-based skip mechanic
 * FR-07: Handles HOST_PROMOTED → unlocks controls if this client is promoted
 */
'use strict';

// ── Session credentials (written by main.js) ──────────────────────────────
const roomId      = new URLSearchParams(location.search).get('roomId');
const token       = new URLSearchParams(location.search).get('token');
const userId      = sessionStorage.getItem('wp_userId');
const displayName = sessionStorage.getItem('wp_displayName') ?? 'Guest';

let role      = sessionStorage.getItem('wp_role') ?? 'guest';
let inviteLink = sessionStorage.getItem('wp_inviteLink') ?? location.href;

// Guard: missing credentials → redirect home
if (!roomId || !userId) {
  location.replace(`/?roomId=${roomId ?? ''}&token=${token ?? ''}`);
}

// ── DOM refs ──────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const roomIdDisplay  = $('room-id-display');
const roleBadge      = $('role-badge');
const memberList     = $('member-list');
const memberCount    = $('member-count');
const emptyState     = $('empty-state');
const emptyHint      = $('empty-state-hint');
const playerArea     = $('player-area');
const videoShell     = $('video-shell');
const videoFrame     = $('video-frame');
const guestOverlay   = $('guest-overlay');
const urlSection     = $('url-section');
const urlInput       = $('url-input');
const hostControls   = $('host-controls');
const hostSeek       = $('host-seek');
const guestMsg       = $('guest-msg');
const btnPlayPause   = $('btn-play-pause');
const seekBar        = $('seek-bar');
const timeCurrent    = $('time-current');
const timeTotal      = $('time-total');
const driftIndicator = $('drift-indicator');
const inviteDisplay  = $('invite-display');

// Queue DOM refs (FR-05)
const queueUrlInput  = $('queue-url-input');
const queueList      = $('queue-list');
const queueEmpty     = $('queue-empty');
const queueCount     = $('queue-count');

// Skip DOM refs (FR-06)
const skipSection    = $('skip-section');
const skipProgress   = $('skip-progress');

// Chat DOM refs (FR-10)
const chatMessages   = $('chat-messages');
const chatInput      = $('chat-input');
const chatEmpty      = $('chat-empty');

// Display Name refs (FR-08)
const nameInput      = $('name-input');

// ── Toast helper ──────────────────────────────────────────────────────────
function toast(message, type = 'info', durationMs = 3500) {
  const icons = { error: '❌', success: '✅', info: 'ℹ️', warn: '⚠️' };
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<span>${icons[type] ?? 'ℹ️'}</span><span>${message}</span>`;
  $('toast-container').appendChild(el);
  setTimeout(() => {
    el.style.animation = 'fadeOut 400ms ease forwards';
    el.addEventListener('animationend', () => el.remove(), { once: true });
  }, durationMs);
}

// ── Sidebar Tab Switcher ──────────────────────────────────────────────────
function switchSidebarTab(tab) {
  ['room', 'chat', 'queue'].forEach(t => {
    $(`stab-${t}`).classList.toggle('active', t === tab);
    $(`stab-${t}`).setAttribute('aria-selected', String(t === tab));
    $(`spanel-${t}`).classList.toggle('active', t === tab);
  });
  // Auto-scroll chat to bottom when switching to chat tab
  if (tab === 'chat' && chatMessages) {
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }
}

// ── Role UI ───────────────────────────────────────────────────────────────
function applyRoleUI() {
  const isHost = role === 'host' || role === 'co-host';

  roleBadge.className = `badge badge-${role === 'host' ? 'host' : role === 'co-host' ? 'cohost' : 'guest'}`;
  roleBadge.textContent = role === 'host' ? '👑 Host' : role === 'co-host' ? '⭐ Co-Host' : '👤 Guest';

  urlSection.classList.toggle('hidden', !isHost);
  hostControls.classList.remove('hidden'); // guests get Play/Pause too, for their own video
  hostSeek.classList.remove('hidden');
  guestMsg.classList.toggle('hidden',  isHost);
  seekBar.disabled = !isHost;
  seekBar.setAttribute('aria-readonly', String(!isHost));
  seekBar.title = isHost ? 'Seek video' : 'Timeline controlled by the host';
  $('sync-video-section').style.display = 'flex';
  updateGuestOverlay();
}

function updateGuestOverlay() {
  const isHost = role === 'host' || role === 'co-host';
  guestOverlay.classList.toggle('hidden', isHost);
}

// ── Invite link display ───────────────────────────────────────────────────
function showInviteLink() {
  roomIdDisplay.textContent = roomId.slice(0, 8) + '…';
  inviteDisplay.textContent = inviteLink;
}

// ── Catch-up flash ────────────────────────────────────────────────────────
function showCatchupFlash() {
  const el = document.createElement('div');
  el.className = 'catchup-flash';
  el.textContent = '⏩ Caught up to live position';
  const playerArea = document.querySelector('.player-area');
  playerArea?.appendChild(el);
  el.addEventListener('animationend', () => el.remove(), { once: true });
}

// ── Time formatting ───────────────────────────────────────────────────────
function fmt(s) {
  s = Math.floor(s ?? 0);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

// ══════════════════════════════════════════════════════════════════════════
// Video player
//
// room.js never talks to a website's player directly. It uses:
//   VideoSources (/js/sources/)  → reads a link: { source, videoId, kind }
//   VideoPlayers (/js/players/)  → one player adapter per website
// ══════════════════════════════════════════════════════════════════════════
let player         = null;   // player adapter for the current website
let activeVideo    = null;   // { source, videoId, kind } of the room's video
let playerBroken   = false;  // the player crashed (YouTube error 5); rebuilt on Sync Now
let seekPending    = false;  // user is actively dragging
let poller         = null;   // seek-bar update interval
let syncVerificationTimer = null;  // verify guest sync (NEW)
let endedReportedForCurrentVideo = false;
let playerReady    = false;
let playerVideoReady = false;
let playerSeekable = false;  // can actually seek (NEW)
let pendingPlayerState = null;
let pendingCatchupFlash = false;
let pendingRetryTimer = null;  // retry backoff timer (NEW)
let pendingRetryCount = 0;     // retry attempt counter (NEW)
const MAX_RETRIES = 5;         // max retry attempts (NEW)
let lastCommandType = null;    // last broadcast command type (NEW)
let commandSuppressUntil = 0;  // suppress window based on command (NEW)
let lastPolledPosition = 0;
let lastPollTs = 0;
let lastBroadcastSeekAt = 0;
let lastIdleCheckAt = 0;       // track idle for periodic sync (NEW)
let lastServerSync = 0;        // track last full server sync (NEW)
let lastStateVersion = 0;      // newest playback version applied so far
let lastSyncMessageTime = 0;   // track when last sync message arrived (NEW)
let lastPositionUpdateTime = 0;   // track when position was last officially updated (NEW)
let lastPositionValue = 0;   // track the position value at last update (NEW)
let isManualSyncRequest = false;  // flag to distinguish manual vs. auto sync
let seekBarUpdateFrameId = null;  // requestAnimationFrame id for seek bar updates
let pendingSeekBarUpdate = false;  // flag to track pending seek bar update
const KEYBOARD_SEEK_STEP_SECONDS = 5;
const DRIFT_THRESHOLD_SMALL = 0.5;  // small drift always broadcasts (NEW)
const DRIFT_THRESHOLD_LARGE = 1.5;  // large drift broadcasts (NEW)
const SUPPRESS_WINDOW_SHORT = 400;  // short suppress for same command (NEW)
const ALLOWED_SYNC_DRIFT = 0.5;  // max allowed drift before resync (NEW)
const SYNC_VERIFY_INTERVAL = 5000;  // verify sync every 10s (NEW)

function isSameVideo(a, b) {
  return !!a && !!b && a.source === b.source && a.videoId === b.videoId;
}

function syncPlayerSnapshot() {
  if (!player || !playerReady) return;

  try {
    const currentTime = player.getCurrentTime();
    const duration = player.getDuration();

    if (Number.isFinite(currentTime) && currentTime >= 0) {
      localPosition = currentTime;
    }
    if (Number.isFinite(duration) && duration > 0) {
      localDuration = duration;
    }
  } catch {
    return;
  }

  updateSeekBar();
  updateTimestamp();
}

function getPlayerTime() {
  if (!player || !playerReady) {
    console.warn("[PlayerTime] Fallback → player not ready", {
      player: !!player,
      playerReady,
      localPosition
    });
    return localPosition;
  }

  try {
    const currentTime = player.getCurrentTime();

    if (Number.isFinite(currentTime) && currentTime >= 0) {
      return currentTime;
    }

    console.warn("[PlayerTime] Fallback → invalid time from player", {
      currentTime,
      localPosition
    });
    return localPosition;

  } catch (err) {
    console.warn("[PlayerTime] Fallback → exception", {
      error: err,
      localPosition
    });
    return localPosition;
  }
}

function getPlayerDuration() {
  if (!player || !playerReady) {
    console.warn("[PlayerDuration] Fallback → player not ready", {
      player: !!player,
      playerReady,
      localDuration
    });
    return localDuration;
  }

  try {
    const duration = player.getDuration();

    if (Number.isFinite(duration) && duration > 0) {
      return duration;
    }

    console.warn("[PlayerDuration] Fallback → invalid duration", {
      duration,
      localDuration
    });
    return localDuration;

  } catch (err) {
    console.warn("[PlayerDuration] Fallback → exception", {
      error: err,
      localDuration
    });
    return localDuration;
  }
}

function isHostController() {
  return role === 'host' || role === 'co-host';
}

function shouldBroadcastHostControl() {
  return isHostController() &&
    ws?.readyState === WebSocket.OPEN &&
    Date.now() > commandSuppressUntil;
}

function suppressHostBroadcast(ms = SUPPRESS_WINDOW_SHORT) {
  commandSuppressUntil = Math.max(commandSuppressUntil, Date.now() + ms);
}

function shouldSuppressBroadcast(commandType) {
  // Only suppress if same command type within suppress window
  return lastCommandType === commandType && Date.now() < commandSuppressUntil;
}

function getCanonicalPosition(now = Date.now()) {
  if (localStatus === 'playing' && lastPositionUpdateTime > 0) {
    return lastPositionValue + ((now - lastPositionUpdateTime) / 1000);
  }

  return lastPositionValue || localPosition || 0;
}

function positionFromPlaybackMessage(msg, status = msg.status ?? localStatus) {
  const effectivePosition = Number(msg.effectivePosition);
  if (Number.isFinite(effectivePosition) && effectivePosition >= 0) {
    return effectivePosition;
  }

  const basePosition = Number(msg.basePosition ?? msg.position);
  if (!Number.isFinite(basePosition) || basePosition < 0) {
    return localPosition;
  }

  const updatedAtMs = Date.parse(msg.updatedAt ?? '');
  const serverNowMs = Date.parse(msg.serverNow ?? '');
  if (status === 'playing' && Number.isFinite(updatedAtMs) && Number.isFinite(serverNowMs)) {
    return basePosition + Math.max(0, (serverNowMs - updatedAtMs) / 1000);
  }

  return basePosition;
}

function applyPlaybackClock(msg, fallbackStatus = localStatus) {
  const nextStatus = ['playing', 'paused', 'ended'].includes(msg.status) ? msg.status : fallbackStatus;
  const nextPosition = positionFromPlaybackMessage(msg, nextStatus);

  localPosition = nextPosition;
  localStatus = nextStatus;
  lastSyncMessageTime = Date.now();
  lastPositionUpdateTime = Date.now();
  lastPositionValue = nextPosition;
  clearDriftIndicator();

  return { position: nextPosition, status: nextStatus };
}

function broadcastHostPlayback(type, position = getCanonicalPosition()) {
  if (!shouldBroadcastHostControl()) return false;
  lastCommandType = type;
  commandSuppressUntil = Date.now() + SUPPRESS_WINDOW_SHORT;
  const status = type === 'PLAY' ? 'playing' : type === 'PAUSE' ? 'paused' : localStatus;
  logSync(`[BROADCAST] type=${type} position=${position.toFixed(1)}s status=${status}`);
  return sendWs({ type, position, status });
}

function canApplyPlayerState() {
  return player && playerReady && playerVideoReady && playerSeekable;
}

function clampPosition(position, duration = localDuration) {
  const safePosition = Math.max(0, position);
  return duration > 0 ? Math.min(safePosition, duration) : safePosition;
}

function flushPendingPlayerState() {
  if (!pendingPlayerState) return;
  if (!canApplyPlayerState()) {
    // Schedule retry with exponential backoff
    if (!pendingRetryTimer) {
      const delay = Math.pow(2, pendingRetryCount) * 100; // 100ms, 200ms, 400ms...
      if (pendingRetryCount < MAX_RETRIES) {
        logSync(`[RETRY] Scheduling retry ${pendingRetryCount + 1}/${MAX_RETRIES} in ${delay}ms`);
        pendingRetryCount++;
        pendingRetryTimer = setTimeout(() => {
          pendingRetryTimer = null;
          flushPendingPlayerState();
        }, delay);
      } else {
        logSync(`[WAIT] Player not ready after retries; keeping pending state until ready:`, pendingPlayerState);
        pendingRetryCount = 0;
      }
    }
    return;
  }

  const nextState = pendingPlayerState;
  pendingPlayerState = null;
  pendingRetryCount = 0;
  if (pendingRetryTimer) {
    clearTimeout(pendingRetryTimer);
    pendingRetryTimer = null;
  }

  try {
    if (typeof nextState.position === 'number' && Number.isFinite(nextState.position)) {
      const duration = getPlayerDuration();
      if (duration > 0) localDuration = duration;
      const pos = clampPosition(nextState.position, duration);
      logSync(`[SEEK-APPLY] Seeking to ${pos.toFixed(1)}s`);
      player.seekTo(pos);
      localPosition = pos;
    }

    if (nextState.status === 'playing') {
      logSync(`[PLAY-APPLY]`);
      player.play();
    } else if (nextState.status === 'paused') {
      logSync(`[PAUSE-APPLY]`);
      player.pause();
    }
  } catch (err) {
    logSync(`[ERROR] Failed to apply state:`, err.message);
    pendingPlayerState = nextState;
    return;
  }

  suppressHostBroadcast();
  syncPlayerSnapshot();

  if (pendingCatchupFlash) {
    pendingCatchupFlash = false;
    showCatchupFlash();
  }
}

function queuePlayerState(nextState, options = {}) {
  pendingPlayerState = { ...(pendingPlayerState ?? {}), ...nextState };
  if (options.showCatchupFlash) {
    pendingCatchupFlash = true;
  }
  flushPendingPlayerState();
}

function handlePlayerReady({ videoReady = true } = {}) {
  playerReady = true;
  // videoReady is false if the adapter is still switching to a newer video;
  // the next 'cued' state change then marks it ready.
  playerVideoReady = videoReady;
  playerSeekable = videoReady;
  logSync(`[PLAYER-READY] videoReady=${videoReady}`);
  startSeekPoller();
  syncPlayerSnapshot();
  lastPolledPosition = getPlayerTime();
  lastPollTs = Date.now();
  lastIdleCheckAt = Date.now();
  flushPendingPlayerState();

  // Give player a moment to stabilize before applying pending state
  setTimeout(() => {
    if (pendingPlayerState) {
      logSync(`[DEFERRED-FLUSH] Applying deferred state after stabilization`);
      flushPendingPlayerState();
    }
  }, 100);
}

// state is one of the adapter's names: unstarted, playing, paused, buffering, ended, cued
function handlePlayerStateChange(state) {
  logSync(`[STATE-CHANGE] ${state}`);

  if (['cued', 'playing', 'paused', 'buffering'].includes(state)) {
    playerVideoReady = true;
    playerSeekable = true;
    syncPlayerSnapshot();
    flushPendingPlayerState();
  }

  if (state === 'playing') {
    endedReportedForCurrentVideo = false;
  } else if (state === 'ended') {
    localStatus = 'ended';
    btnPlayPause.textContent = '▶';

    if (!endedReportedForCurrentVideo) {
      endedReportedForCurrentVideo = true;
      logSync(`[VIDEO-ENDED]`);
      onVideoEnded();
    }
  }

  syncPlayerSnapshot();
}

function handlePlayerError({ code, crashed }) {
  console.error('[room.js] player error', code);
  // crashed: the player itself failed (YouTube error 5, seen after far seeks).
  // It stays dead until it is rebuilt. Otherwise the video can't be played at all.
  if (crashed) {
    playerBroken = true;
    toast('Video stopped. Press Sync Now to restart it.', 'error');
    return;
  }
  toast('Could not load this video.', 'error');
}

// The website's player replaces #video-frame; put a fresh one back if it is gone.
function ensureVideoFrame() {
  if (!document.getElementById('video-frame')) {
    const frame = document.createElement('div');
    frame.id = 'video-frame';
    videoShell.prepend(frame);
  }
}

function destroyPlayer() {
  try { player?.destroy(); } catch { /* already gone */ }
  player = null;
  playerReady = false;
  playerVideoReady = false;
  playerSeekable = false;
}

// Ask the right player adapter to play this video, creating the player if needed.
function loadVideoIntoPlayer(video) {
  const Player = window.VideoPlayers?.[video.source];
  if (!Player) {
    toast('This video link is not supported.', 'error');
    return false;
  }

  if (player && player.source !== video.source) destroyPlayer();

  if (!player) {
    ensureVideoFrame();
    logSync(`[INIT-PLAYER] Creating ${video.source} player for ${video.videoId}`);
    player = new Player('video-frame', {
      onReady: handlePlayerReady,
      onStateChange: handlePlayerStateChange,
      onError: handlePlayerError,
    });
  } else {
    logSync(`[CUE-VIDEO] Cueing ${video.videoId}`);
  }

  try {
    player.load(video.videoId);
  } catch (err) {
    logSync(`[ERROR] Failed to load video: ${err.message}`);
  }
  return true;
}

// Throw away a dead player and build a fresh one for the same video.
function rebuildPlayer() {
  logSync(`[REBUILD-PLAYER] Replacing dead player for ${activeVideo?.videoId}`);
  playerBroken = false;
  destroyPlayer();
  if (activeVideo) loadVideoIntoPlayer(activeVideo);
}

function createPlayer(videoUrl) {
  const video = VideoSources.parse(videoUrl);
  if (!video || !window.VideoPlayers?.[video.source]) {
    toast('This video link is not supported.', 'error');
    return false;
  }

  logSync(`[CREATE-PLAYER] Loading ${video.source} ${video.kind} ${video.videoId}`);
  emptyState.classList.add('hidden');
  videoShell.classList.remove('hidden');
  videoShell.dataset.kind = video.kind;  // 'short' → upright 9:16 frame (see room.html)
  endedReportedForCurrentVideo = false;
  playerVideoReady = false;
  playerSeekable = false;
  activeVideo = video;
  localDuration = 0;
  lastPolledPosition = 0;
  lastPollTs = Date.now();
  lastBroadcastSeekAt = 0;
  lastIdleCheckAt = Date.now();
  lastServerSync = 0;
  lastSyncMessageTime = Date.now();  // Reset sync baseline for new video
  lastPositionUpdateTime = Date.now();  // Reset position tracking
  lastPositionValue = 0;  // New video starts at 0
  clearDriftIndicator();
  renderSeekBar(0, 0);

  // Destroy existing polling
  if (poller) clearInterval(poller);
  if (pendingRetryTimer) {
    clearTimeout(pendingRetryTimer);
    pendingRetryTimer = null;
  }
  if (syncVerificationTimer) {
    clearInterval(syncVerificationTimer);
    syncVerificationTimer = null;
  }

  loadVideoIntoPlayer(video);
  startSeekPoller();
  startSyncVerification();  // Start verifying guest sync
  
  // Focus player for keyboard input with retries
  setTimeout(() => {
    videoShell?.focus();
    playerArea?.focus();
    logSync(`[FOCUS-INIT] Set focus to video elements`);
  }, 100);
  
  // Create click blocker overlay for hosts
  createClickBlocker();
  
  return true;
}

function createClickBlocker() {
  if (!isHostController()) return;
  
  // Create transparent overlay to handle the player's own click pause/play
  let blocker = document.getElementById('video-click-blocker');
  if (blocker) blocker.remove();
  
  blocker = document.createElement('div');
  blocker.id = 'video-click-blocker';
  blocker.style.cssText = `
    position: absolute;
    top: 0; left: 0; right: 0; bottom: 0;
    background: transparent;
    z-index: 1;
    pointer-events: auto;
    cursor: pointer;
  `;
  
  // Handle click for play/pause toggle
  blocker.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    logSync(`[CLICK-HANDLED] Click intercepted on video - toggling play/pause`);
    togglePlay();
  }, true);
  
  // Handle double-click for fullscreen or custom action
  blocker.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    logSync(`[DBLCLICK-HANDLED] Double-click intercepted on video`);
  }, true);
  
  videoShell?.appendChild(blocker);
  logSync(`[CLICK-BLOCKER] Created for host - clicks handle play/pause`);
}

function startSeekPoller() {
  if (poller) clearInterval(poller);
  poller = setInterval(() => {
    if (!player || !playerReady || !playerVideoReady || seekPending) return;
    syncPlayerSnapshot();

    const now = Date.now();
    const current = getPlayerTime();

    lastPolledPosition = current;
    lastPollTs = now;
  }, 500);
}

// ──────────────────────────────────────────────────────────────────────────
// Local playback state tracking (used for seek bar, re-broadcast on rejoin)
// ──────────────────────────────────────────────────────────────────────────
let localPosition  = 0;
let localStatus    = 'paused';
let localDuration  = 0;  // set once known
let activeDriftSeconds = 0;

function setDriftIndicator(driftSeconds = 0) {
  activeDriftSeconds = Number.isFinite(driftSeconds) ? driftSeconds : 0;

  if (!driftIndicator) return;

  const driftMagnitude = Math.abs(activeDriftSeconds);
  if (driftMagnitude <= ALLOWED_SYNC_DRIFT) {
    driftIndicator.textContent = '';
    driftIndicator.className = 'drift-indicator hidden';
    return;
  }

  const isAhead = activeDriftSeconds > 0;
  driftIndicator.textContent = `${isAhead ? 'Ahead' : 'Behind'} ${driftMagnitude.toFixed(1)}s`;
  driftIndicator.className = `drift-indicator ${isAhead ? 'drift-ahead' : 'drift-behind'}`;
}

function clearDriftIndicator() {
  setDriftIndicator(0);
}

function renderSeekBar(position = localPosition, duration = localDuration) {
  const pct = duration > 0 ? (clampPosition(position, duration) / duration) * 100 : 0;
  seekBar.value = Math.max(0, Math.min(100, pct));
  seekBar.style.setProperty('--progress', `${seekBar.value}%`);
  timeCurrent.textContent = fmt(position);
  timeTotal.textContent = fmt(duration);
  setDriftIndicator(activeDriftSeconds);
}

function updateSeekBar() {
  if (seekPending) return;
  if (!localDuration) {
    renderSeekBar(localPosition, localDuration);
    return;
  }
  
  // Cancel any pending seek bar update animation frame
  if (seekBarUpdateFrameId) {
    cancelAnimationFrame(seekBarUpdateFrameId);
  }
  
  pendingSeekBarUpdate = true;
  
  // Use requestAnimationFrame for smooth seek bar updates
  seekBarUpdateFrameId = requestAnimationFrame(() => {
    if (!pendingSeekBarUpdate) return;
    
    renderSeekBar();
    
    pendingSeekBarUpdate = false;
    seekBarUpdateFrameId = null;
    logSync(`[SEEK-BAR-UPDATE] Position: ${fmt(localPosition)} / ${fmt(localDuration)}`);
  });
}

function updateTimestamp() {
  timeCurrent.textContent = fmt(localPosition);
}

/**
 * FR-05: When the current video ends, notify the server to auto-play next.
 */
function onVideoEnded() {
  if (role === 'host' || role === 'co-host') {
    sendWs({ type: 'VIDEO_ENDED' });
  }
}

// ══════════════════════════════════════════════════════════════════════════
// WebSocket Connection
// ══════════════════════════════════════════════════════════════════════════
const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?roomId=${roomId}&token=${token}`;
let ws;
let reconnectAttempts = 0;
const MAX_RECONNECT   = 5;

function logSync(...args) {
  console.info('[room.js]', ...args);
}

function sendWs(message) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    console.warn('[room.js] WS send skipped; socket not open yet', message);
    toast('Connection is still starting. Try again in a moment.', 'warn', 2500);
    return false;
  }

  ws.send(JSON.stringify(message));
  logSync('sent', message);
  return true;
}

function connect() {
  logSync('connecting to', WS_URL);
  ws = new WebSocket(WS_URL);

  ws.addEventListener('open', () => {
    reconnectAttempts = 0;
    logSync('socket open');
    sendWs({ type: 'JOIN', roomId, userId, role, displayName });
  });

  ws.addEventListener('message', ({ data }) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    logSync('received', msg);
    handleMessage(msg);
  });

  ws.addEventListener('close', () => {
    logSync('socket closed');
    if (reconnectAttempts < MAX_RECONNECT) {
      reconnectAttempts++;
      const delay = Math.min(500 * 2 ** reconnectAttempts, 10_000);
      toast(`Connection lost — reconnecting in ${Math.round(delay/1000)}s…`, 'warn', delay);
      setTimeout(connect, delay);
    } else {
      toast('Could not reconnect. Please refresh.', 'error', 10_000);
    }
  });

  ws.addEventListener('error', (e) => {
    console.error('[room.js] WS error', e);
  });
}

// ── Incoming message handler ──────────────────────────────────────────────
function handleMessage(msg) {
  logSync(`[RCV-${msg.type}]`, msg);

  // Playback messages carry a version. An older one arrived late: ignore it.
  if (msg.version < lastStateVersion) return;
  if (msg.version) lastStateVersion = msg.version;
  
  switch (msg.type) {

    // FR-03: Late-join catch-up
    case 'CATCHUP':
      logSync(`[CATCHUP] position=${msg.position}, status=${msg.status}`);
      if (msg.url && !createPlayer(msg.url)) {
        break;
      }
      applyPlaybackClock(msg, msg.status ?? 'paused');
      if (msg.url) {
        queuePlayerState(
          { position: localPosition, status: localStatus },
          { showCatchupFlash: true }
        );
      }
      updateSeekBar();
      break;

    // FR-02: Playback sync
    case 'PLAY':
      logSync(`[PLAY] position=${msg.position}`);
      applyPlaybackClock(msg, 'playing');
      queuePlayerState({ position: localPosition, status: 'playing' });
      btnPlayPause.textContent = '⏸';
      break;

    case 'PAUSE':
      logSync(`[PAUSE] position=${msg.position}`);
      applyPlaybackClock(msg, 'paused');
      queuePlayerState({ position: localPosition, status: 'paused' });
      btnPlayPause.textContent = '▶';
      break;

    case 'SEEK':
      logSync(`[SEEK] position=${msg.position} status=${msg.status ?? localStatus}`);
      applyPlaybackClock(msg, localStatus);
      queuePlayerState({
        position: localPosition,
        ...(['playing', 'paused', 'ended'].includes(msg.status) ? { status: msg.status } : {}),
      });
      updateSeekBar();
      break;

    // Current room state, sent every few seconds. Ignored on purpose:
    // players only move to the room's time when someone presses "Sync Now".
    case 'STATE':
      break;

    // New video loaded by host
    case 'LOAD':
      logSync(`[LOAD] url=${msg.url}`);
      if (!createPlayer(msg.url)) break;
      applyPlaybackClock(msg, 'paused');
      endedReportedForCurrentVideo = false;
      queuePlayerState({ position: 0, status: 'paused' });
      updateSeekBar();
      break;

    // FR-07: This client is promoted to host
    case 'HOST_PROMOTED':
      logSync(`[HOST-PROMOTED] userId=${msg.userId}`);
      if (msg.userId === userId) {
        role = msg.role ?? 'host';
        applyRoleUI();
        toast('You are now the host!', 'success');
      }
      break;

    // Member list update (NFR-05: show who's in the room)
    case 'MEMBER_LIST':
      renderMembers(msg.members ?? []);
      break;

    // FR-05: Queue update
    case 'QUEUE_UPDATE':
      renderQueue(msg.queue ?? []);
      break;

    // FR-06: Skip vote status
    case 'SKIP_STATUS':
      updateSkipProgress(msg.count ?? 0, msg.needed ?? 0);
      break;

    // FR-10: Chat message received
    case 'CHAT_MSG':
      renderChatMessage(msg);
      break;

    // FR-10: Emoji reaction received
    case 'CHAT_REACTION':
      renderChatReaction(msg);
      break;

    // FR-10: Earlier messages, sent once when we join or reconnect
    case 'CHAT_HISTORY':
      renderChatHistory(msg.messages ?? []);
      break;

    // FR-05: Queue is empty (no next video)
    case 'QUEUE_EMPTY':
      toast('Queue is empty — no next video.', 'info');
      break;

    case 'ERROR':
      logSync(`[ERROR-MSG] ${msg.message}`);
      toast(msg.message, 'error');
      break;
    
    // Sync verification from guests (host only)
    case 'SYNC_CHECK':
      handleSyncCheck(msg);
      break;

    // Sync request from guest asking for host's current time
    case 'SYNC_REQUEST':
      handleSyncRequest(msg);
      break;

    // Sync response from host with their current time
    case 'SYNC_RESPONSE':
      handleSyncResponse(msg);
      break;
  }
 }

// ── Member list rendering ─────────────────────────────────────────────────
function renderMembers(members) {
  memberCount.textContent = `${members.length} watching`;
  memberList.innerHTML = '';
  members.forEach(m => {
    const el = document.createElement('div');
    el.className = 'member-item';
    const initial = (m.displayName ?? '?')[0].toUpperCase();
    const badgeClass = m.role === 'host' ? 'badge-host' : m.role === 'co-host' ? 'badge-cohost' : 'badge-guest';
    const roleLabel  = m.role === 'host' ? '👑 Host' : m.role === 'co-host' ? '⭐ Co-Host' : 'Guest';
    el.innerHTML = `
      <div class="member-avatar" aria-hidden="true">${initial}</div>
      <span class="member-name">${escapeHtml(m.displayName ?? 'Guest')}</span>
      <span class="badge ${badgeClass}">${roleLabel}</span>
    `;
    memberList.appendChild(el);
  });
}

// ══════════════════════════════════════════════════════════════════════════
// FR-05: Queue UI
// ══════════════════════════════════════════════════════════════════════════

/**
 * Render the queue list from server data.
 */
function renderQueue(queue) {
  queueCount.textContent = `(${queue.length})`;
  queueList.innerHTML = '';

  if (queue.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'queue-empty-msg';
    emptyEl.textContent = 'No videos in queue yet. Nominate one above!';
    queueList.appendChild(emptyEl);
    return;
  }

  queue.forEach((entry, idx) => {
    const el = document.createElement('div');
    el.className = 'queue-item';
    el.dataset.queueId = entry.id;

    // Extract a friendly display name from the URL
    const displayUrl = extractVideoLabel(entry.url);

    let removeBtn = '';
    if (role === 'host' || role === 'co-host') {
      removeBtn = `<button class="queue-remove-btn" onclick="removeFromQueue(${entry.id})" aria-label="Remove from queue">✕</button>`;
    }

    el.innerHTML = `
      <span class="queue-rank">#${idx + 1}</span>
      <div class="queue-info">
        <span class="queue-url"></span>
        <span class="queue-meta"></span>
      </div>
      <div class="queue-actions">
        <button class="queue-vote-btn" onclick="upvoteQueue(${entry.id})" aria-label="Upvote">
          ▲ ${entry.upvotes}
        </button>
        ${removeBtn}
      </div>
    `;

    // Text that came from users: set as plain text, never as HTML, or it could run as code
    const urlEl = el.querySelector('.queue-url');
    urlEl.textContent = displayUrl;
    urlEl.title = entry.url;
    el.querySelector('.queue-meta').textContent =
      `Added by ${entry.added_by === userId ? 'you' : entry.added_by?.slice(0, 8) + '…'}`;

    queueList.appendChild(el);
  });
}

/**
 * Extract a human-readable label from a video URL.
 */
function extractVideoLabel(url) {
  const source = VideoSources.findSource(url);
  if (source) {
    const video = source.parse(url);
    return `${source.label}${video.kind === 'short' ? ' Short' : ''} · ${video.videoId}`;
  }
  try {
    const u = new URL(url);
    return u.hostname + u.pathname;
  } catch {
    return url.length > 40 ? url.slice(0, 40) + '…' : url;
  }
}

/**
 * Add a video to the queue (FR-05).
 */
function addToQueue() {
  const url = queueUrlInput.value.trim();
  if (!url) { toast('Enter a video URL to nominate.', 'error'); return; }
  sendWs({ type: 'QUEUE_ADD', url });
  queueUrlInput.value = '';
  toast('Video added to queue!', 'success');
}

/**
 * Upvote a queue entry (FR-05).
 */
function upvoteQueue(queueId) {
  sendWs({ type: 'QUEUE_UPVOTE', queueId });
}

/**
 * Remove a queue entry — host only (FR-05).
 */
function removeFromQueue(queueId) {
  sendWs({ type: 'QUEUE_REMOVE', queueId });
}

// ══════════════════════════════════════════════════════════════════════════
// FR-06: Skip Vote UI
// ══════════════════════════════════════════════════════════════════════════

/**
 * Vote to skip the current video (FR-06).
 */
function voteSkip() {
  sendWs({ type: 'SKIP_VOTE' });
}

/**
 * Update the skip vote progress display.
 */
function updateSkipProgress(count, needed) {
  skipProgress.textContent = `${count} / ${needed} votes`;
}

// ══════════════════════════════════════════════════════════════════════════
// FR-10: Live Chat
// ══════════════════════════════════════════════════════════════════════════

/**
 * Send a chat message.
 */
function sendChat() {
  const text = chatInput.value.trim();
  if (!text) return;
  sendWs({ type: 'CHAT_MSG', text });
  chatInput.value = '';
}

/**
 * Send an emoji reaction.
 */
function sendReaction(emoji) {
  sendWs({ type: 'CHAT_REACTION', emoji });
}

/**
 * Format a timestamp for chat display.
 */
function fmtTime(isoStr) {
  try {
    const d = new Date(isoStr);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * Sanitize text for HTML display (prevent XSS).
 */
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

/**
 * Render a single chat message in the chat panel.
 */
function renderChatMessage(msg) {
  // Remove empty state
  if (chatEmpty) chatEmpty.remove();

  const el = document.createElement('div');

  if (msg.isSystem) {
    el.className = 'chat-msg chat-msg-system';
    el.textContent = msg.text;
  } else {
    el.className = 'chat-msg';
    const initial = (msg.displayName ?? '?')[0].toUpperCase();
    const isMe = msg.userId === userId;
    el.innerHTML = `
      <div class="chat-avatar" aria-hidden="true">${initial}</div>
      <div class="chat-body">
        <span class="chat-author" style="${isMe ? 'color: var(--success);' : ''}">${escapeHtml(msg.displayName ?? 'Guest')}</span>
        <span class="chat-time">${fmtTime(msg.timestamp)}</span>
        <div class="chat-text">${escapeHtml(msg.text)}</div>
      </div>
    `;
  }

  chatMessages.appendChild(el);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

/**
 * Render an emoji reaction in the chat panel.
 */
function renderChatReaction(msg) {
  if (chatEmpty) chatEmpty.remove();

  const el = document.createElement('div');
  el.className = 'chat-msg';
  const initial = (msg.displayName ?? '?')[0].toUpperCase();
  el.innerHTML = `
    <div class="chat-avatar" aria-hidden="true">${initial}</div>
    <div class="chat-body">
      <span class="chat-author">${escapeHtml(msg.displayName ?? 'Guest')}</span>
      <span class="chat-time">${fmtTime(msg.timestamp)}</span>
      <div class="chat-reaction-bubble">${escapeHtml(msg.emoji)}</div>
    </div>
  `;
  chatMessages.appendChild(el);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

/**
 * Render chat history for late joiners (FR-10 + FR-03).
 * Clears the chat first, or a reconnect would show every message twice.
 */
function renderChatHistory(messages) {
  chatMessages.innerHTML = '';
  messages.forEach(msg => {
    if (msg.type === 'CHAT_REACTION') renderChatReaction(msg);
    else renderChatMessage(msg);
  });
}

// ══════════════════════════════════════════════════════════════════════════
// FR-08: Display Name Change (mid-session)
// ══════════════════════════════════════════════════════════════════════════

/**
 * Change display name mid-session.
 */
function changeName() {
  const newName = nameInput.value.trim();
  if (!newName) { toast('Enter a display name.', 'error'); return; }
  sendWs({ type: 'SET_NAME', displayName: newName });
  sessionStorage.setItem('wp_displayName', newName);
  toast(`Display name changed to "${newName}"`, 'success');
}

// ══════════════════════════════════════════════════════════════════════════
// Host control functions (FR-02 / FR-04)
// ══════════════════════════════════════════════════════════════════════════

function togglePlay() {
  // Guests play/pause only their own video. "Sync Now" brings them back to the room.
  if (!isHostController()) {
    if (!canApplyPlayerState()) return;
    if (player.isPlaying()) {
      player.pause();
      btnPlayPause.textContent = '▶';
    } else {
      player.play();
      btnPlayPause.textContent = '⏸';
    }
    return;
  }

  const position = getCanonicalPosition();
  if (localStatus === 'playing') {
    logSync(`[PLAY-BTN] Pausing video at ${position.toFixed(1)}s`);
    sendWs({ type: 'PAUSE', position });
  } else {
    logSync(`[PLAY-BTN] Playing video from ${position.toFixed(1)}s`);
    sendWs({ type: 'PLAY', position });
  }
}

// Seek bar: local visual update while dragging
function onSeekInput(value) {
  seekPending = true;
  const duration = getPlayerDuration();
  const s = duration ? (parseFloat(value) / 100) * duration : 0;
  
  // Update time display smoothly using requestAnimationFrame
  if (seekBarUpdateFrameId) {
    cancelAnimationFrame(seekBarUpdateFrameId);
  }
  
  seekBarUpdateFrameId = requestAnimationFrame(() => {
    seekBar.style.setProperty('--progress', `${value}%`);
    timeCurrent.textContent = fmt(s);
    seekBarUpdateFrameId = null;
  });
}

// Seek bar: committed → broadcast SEEK
function onSeekCommit(value) {
  const duration = getPlayerDuration();
  if (!duration) {
    seekPending = false;
    renderSeekBar();
    toast('Video timing is not ready yet. Try again in a moment.', 'warn');
    return;
  }

  seekPending   = false;
  localPosition = (parseFloat(value) / 100) * duration;
  updateSeekBar();
  logSync(`[SEEK-COMMIT] Seeking to ${localPosition.toFixed(1)}s via seek bar`);
  sendWs({ type: 'SEEK', position: localPosition });
}

function commitKeyboardSeek(nextPosition) {
  const duration = getPlayerDuration();
  if (!duration) return false;

  seekPending = false;
  localPosition = Math.max(0, Math.min(nextPosition, duration));
  updateSeekBar();
  logSync(`[SEEK-KEYBOARD] Arrow key seek to ${localPosition.toFixed(1)}s`);
  sendWs({ type: 'SEEK', position: localPosition });
  return true;
}

function handlePlayerAreaKeydown(event) {
  if (!isHostController() || videoShell.classList.contains('hidden')) return;

  let nextPosition = null;
  let keyName = '';
  let handled = false;

  if (event.key === 'ArrowLeft') {
    nextPosition = getCanonicalPosition() - KEYBOARD_SEEK_STEP_SECONDS;
    keyName = 'ArrowLeft';
    handled = true;
  } else if (event.key === 'ArrowRight') {
    nextPosition = getCanonicalPosition() + KEYBOARD_SEEK_STEP_SECONDS;
    keyName = 'ArrowRight';
    handled = true;
  } else if (event.key === 'Home') {
    nextPosition = 0;
    keyName = 'Home';
    handled = true;
  } else if (event.key === 'End') {
    nextPosition = getPlayerDuration();
    keyName = 'End';
    handled = true;
  }

  if (!handled) return;

  event.preventDefault();
  event.stopPropagation();
  logSync(`[KEY-${keyName}] Current: ${getCanonicalPosition().toFixed(1)}s → Next: ${nextPosition.toFixed(1)}s`);
  commitKeyboardSeek(nextPosition);
}

// Global keyboard handler as fallback for arrow keys
document.addEventListener('keydown', (event) => {
  if (!isHostController() || videoShell?.classList.contains('hidden')) return;
  
  // Only handle if video player has focus or player area has focus
  const isFocused = document.activeElement === videoShell || 
                    document.activeElement === playerArea ||
                    document.activeElement === document.body;
  
  if (!isFocused && !videoShell?.contains(document.activeElement)) return;
  
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
    // Dispatch to the normal handler
    const customEvent = new KeyboardEvent('keydown', {
      key: event.key,
      code: event.code,
      bubbles: true,
    });
    playerArea?.dispatchEvent(customEvent);
  }
}, true);

// Load URL (host panel)
function loadVideo() {
  const url = urlInput.value.trim();
  if (!url) { toast('Enter a video URL first.', 'error'); return; }
  sendWs({ type: 'LOAD', url });
  urlInput.value = '';
}

// Copy invite link
function copyInvite() {
  navigator.clipboard.writeText(inviteLink)
    .then(() => toast('Invite link copied!', 'success'))
    .catch(() => toast('Could not copy — please copy manually.', 'warn'));
}

// Leave room
function leaveRoom() {
  logSync(`[LEAVING-ROOM]`);
  if (ws) ws.close();
  if (poller) clearInterval(poller);
  if (pendingRetryTimer) clearTimeout(pendingRetryTimer);
  if (syncVerificationTimer) clearInterval(syncVerificationTimer);
  destroyPlayer();
  sessionStorage.clear();
  location.replace('/');
}

// ── Sync Verification (NEW) ────────────────────────────────────────────────
function startSyncVerification() {
  if (isHostController()) return; // Only guests verify
  
  if (syncVerificationTimer) clearInterval(syncVerificationTimer);
  
  syncVerificationTimer = setInterval(() => {
    if (videoShell.classList.contains('hidden') || !playerReady) return;
    
    // Calculate expected position based on time elapsed since last position update
    const now = Date.now();
    const elapsedMs = now - lastPositionUpdateTime;
    const elapsedSec = elapsedMs / 1000;
    
    // Expected position advances only if video is playing
    const expectedPos = localStatus === 'playing' 
      ? lastPositionValue + elapsedSec
      : lastPositionValue;
    
    // Verify we're at expected position
    const actualPos = getPlayerTime();
    const signedDrift = actualPos - expectedPos;
    const drift = Math.abs(signedDrift);
    
    if (drift > ALLOWED_SYNC_DRIFT) {
      setDriftIndicator(signedDrift);
      renderSeekBar(actualPos, localDuration);
      logSync(`[SYNC-VERIFY] DRIFT DETECTED: status=${localStatus}, expected=${expectedPos.toFixed(1)}s (base=${localPosition.toFixed(1)}s + elapsed=${elapsedSec.toFixed(1)}s), actual=${actualPos.toFixed(1)}s, diff=${signedDrift.toFixed(1)}s`);
    } else {
      clearDriftIndicator();
      logSync(`[SYNC-VERIFY] OK - status=${localStatus}, drift=${drift.toFixed(2)}s within tolerance (actual=${actualPos.toFixed(1)}s, expected=${expectedPos.toFixed(1)}s)`);
    }
  }, SYNC_VERIFY_INTERVAL);
  
  logSync(`[SYNC-VERIFY] Started verification interval (${SYNC_VERIFY_INTERVAL}ms)`);
}

function handleSyncCheck(msg) {
  if (!isHostController()) return;
  
  const guestPos = msg.position;
  const guestExpected = msg.expected;
  const guestDrift = msg.drift;
  const guestStatus = msg.status ?? 'unknown';
  const hostExpected = getCanonicalPosition();
  const hostDrift = Math.abs(hostExpected - guestPos);
  const hostStatus = localStatus;
  
  logSync(`[SYNC-CHECK-RCV] From guest: status=${guestStatus}, roomStatus=${hostStatus}, pos=${guestPos.toFixed(1)}s, expected=${guestExpected.toFixed(1)}s, room-pos=${hostExpected.toFixed(1)}s`);
  
  // For timestamp divergence, do not let a host's local player become authority.
  // Clients request the canonical room timestamp from the server instead.
  if (hostDrift > ALLOWED_SYNC_DRIFT) {
    logSync(`[SYNC-INFO] Guest has drift=${hostDrift.toFixed(1)}s from room position=${hostExpected.toFixed(1)}s (guest=${guestPos.toFixed(1)}s).`);
  }
}

// ── Legacy Sync Request Handler ─────────────────────────────────────────────
// Kept only for compatibility with older servers; current server replies directly.
function handleSyncRequest(msg) {
  if (!isHostController()) return; // Only hosts respond
  
  const hostPos = getPlayerTime();
  logSync(`[SYNC-REQUEST-RCV] Guest requesting sync, host current position=${hostPos.toFixed(1)}s`);
  
  // Send our current position back to the requesting guest
  sendWs({
    type: 'SYNC_RESPONSE',
    requestedBy: msg.requestedBy,
    hostId: userId,
    position: hostPos,
    status: localStatus,
  });
}

// Apply canonical sync response from the server.
function handleSyncResponse(msg) {
  if (playerBroken) rebuildPlayer();

  // The host loaded another video and we missed it: switch to it like a late joiner.
  const video = VideoSources.parse(msg.url);
  if (video && !isSameVideo(video, activeVideo)) {
    handleMessage({ ...msg, type: 'CATCHUP' });
    isManualSyncRequest = false;
    return;
  }

  const { position, status } = applyPlaybackClock(msg, msg.status ?? localStatus);
  logSync(`[SYNC-RESPONSE-RCV] source=${msg.source ?? 'legacy'} position=${position.toFixed(1)}s status=${status}`);

  queuePlayerState({ position, status });
  updateSeekBar();
  btnPlayPause.textContent = status === 'playing' ? '⏸' : '▶';

  if (isManualSyncRequest) {
    toast(`Synced to room timestamp: ${fmt(position)}`, 'success', 3000);
  }

  isManualSyncRequest = false;
}

// Request canonical room timestamp from the server and seek this client to it.
function requestSyncFromHosts() {
  if (videoShell.classList.contains('hidden')) {
    toast('No video loaded yet.', 'warn');
    return;
  }
  
  // Reset responses array and set manual request flag
  isManualSyncRequest = true;
  
  logSync(`[SYNC-REQUEST] Requesting canonical room timestamp`);
  toast('Syncing to room timestamp...', 'info');
  
  sendWs({ type: 'SYNC_REQUEST' });
}

// ── Enter url with Enter key ──────────────────────────────────────────────
urlInput?.addEventListener('keydown', e => { if (e.key === 'Enter') loadVideo(); });
queueUrlInput?.addEventListener('keydown', e => { if (e.key === 'Enter') addToQueue(); });
chatInput?.addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });
nameInput?.addEventListener('keydown', e => { if (e.key === 'Enter') changeName(); });
playerArea?.addEventListener('keydown', handlePlayerAreaKeydown);

// ── Bootstrap ─────────────────────────────────────────────────────────────
(function init() {
  logSync(`[INIT] Role=${role}, UserId=${userId}, RoomId=${roomId}`);
  applyRoleUI();
  showInviteLink();
  lastSyncMessageTime = Date.now();  // Initialize sync baseline
  if (role === 'guest') {
    emptyHint.textContent = 'Waiting for the host to load a video…';
  }
  
  // FR-08: Pre-fill display name input
  if (nameInput) nameInput.value = displayName;
  
  // Ensure player area is focusable for keyboard controls
  playerArea?.setAttribute('tabindex', '0');
  playerArea?.addEventListener('focus', () => {
    logSync(`[FOCUS] Player area focused`);
  });
  
  connect();
})();
