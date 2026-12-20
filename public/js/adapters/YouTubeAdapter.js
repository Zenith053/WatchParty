/**
 * YouTubeAdapter.js — the one adapter for YouTube (normal videos and Shorts)
 *
 * Implements the VideoAdapter interface. It is the only code in WatchParty
 * that knows YouTube's link formats, its IFrame Player API (YT.Player,
 * playVideo, state numbers) and its ready signal.
 *
 * Runs in the browser (window.YouTubeAdapter) and in Node (require); Node only
 * uses the static link methods.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./VideoAdapter'));
  else root.YouTubeAdapter = factory(root.VideoAdapter);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (VideoAdapter) {
  'use strict';

  const HOSTS = new Set([
    'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
    'www.youtube-nocookie.com', 'youtu.be',
  ]);

  // Letters, digits, _ and - only. Real ids are 11 characters, but the rule is
  // loose so old links and tests keep working. It still blocks HTML or script.
  const ID_PATTERN = /^[\w-]+$/;

  // YouTube's state numbers → our state names (VideoAdapter.STATES).
  const STATE_NAMES = {
    [-1]: 'unstarted',
    0: 'ended',
    1: 'playing',
    2: 'paused',
    3: 'buffering',
    5: 'cued',
  };

  // YouTube error 5: its HTML5 player failed (seen after far seeks) and stays
  // dead until rebuilt. Other codes mean the video can't be played at all.
  const CRASH_CODE = 5;

  // Resolves once YouTube's IFrame API is loaded. On a reload the cached API
  // can finish before this file runs, so check YT.loaded first and only then
  // wait for YouTube's one-time onYouTubeIframeAPIReady call. Made on first
  // use, so Node (which has no window) never touches it.
  let apiReady = null;
  function whenApiReady() {
    if (!apiReady) {
      apiReady = new Promise((resolve) => {
        if (window.YT && window.YT.loaded) resolve();
        else window.onYouTubeIframeAPIReady = resolve;
      });
    }
    return apiReady;
  }

  class YouTubeAdapter extends VideoAdapter {
    static source = 'youtube';
    static label = 'YouTube';

    // ── Links ───────────────────────────────────────────────────────────

    /**
     *   https://www.youtube.com/watch?v=ID        → { videoId: ID, kind: 'video' }
     *   https://youtu.be/ID                       → { videoId: ID, kind: 'video' }
     *   https://www.youtube-nocookie.com/embed/ID → { videoId: ID, kind: 'video' }
     *   https://www.youtube.com/shorts/ID         → { videoId: ID, kind: 'short' }
     */
    static parse(raw) {
      let url;
      try { url = new URL(raw); } catch { return null; }

      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      if (!HOSTS.has(url.hostname)) return null;

      const parts = url.pathname.split('/').filter(Boolean);
      let videoId = url.searchParams.get('v');
      let kind = 'video';

      if (!videoId && url.hostname === 'youtu.be' && parts.length === 1) {
        videoId = parts[0];
      } else if (!videoId && parts.length === 2 && parts[0] === 'embed') {
        videoId = parts[1];
      } else if (!videoId && parts.length === 2 && parts[0] === 'shorts') {
        videoId = parts[1];
        kind = 'short';
      }

      if (!videoId || !ID_PATTERN.test(videoId)) return null;
      return { source: 'youtube', videoId, kind };
    }

    /**
     * Normal videos: the privacy-enhanced embed URL (as before).
     * Shorts: keep a /shorts/ URL, so every client knows to show them upright.
     */
    static normalize(raw) {
      const video = this.parse(raw);
      if (!video) return null;
      if (video.kind === 'short') return `https://www.youtube.com/shorts/${video.videoId}`;
      return `https://www.youtube-nocookie.com/embed/${video.videoId}?enablejsapi=1&rel=0`;
    }

    // ── Player ──────────────────────────────────────────────────────────

    constructor(elementId, events) {
      super(elementId, events);
      this.yt = null;          // the YT.Player, made once the API is ready
      this.isReady = false;
      this.videoId = null;     // the newest video asked for
      this.destroyed = false;
    }

    load(videoId) {
      this.videoId = videoId;
      if (!this.yt) {
        whenApiReady().then(() => this.create());
        return;
      }
      // Still starting: handleReady() switches to the newest video.
      if (!this.isReady) return;
      this.yt.cueVideoById({ videoId, startSeconds: 0 });
    }

    create() {
      if (this.yt || this.destroyed) return;
      this.yt = new window.YT.Player(this.elementId, {
        width: '100%',
        height: '100%',
        videoId: this.videoId,
        host: 'https://www.youtube-nocookie.com',
        playerVars: {
          rel: 0,
          controls: 0,
          disablekb: 1,
          modestbranding: 1,
          playsinline: 1,
          origin: location.origin,
        },
        // YouTube's events → our interface
        events: {
          onReady: () => this.handleReady(),
          onStateChange: (event) => this.emit('onStateChange', STATE_NAMES[event.data] ?? 'unstarted'),
          onError: (event) => this.emit('onError', { code: event.data, crashed: event.data === CRASH_CODE }),
        },
      });
    }

    handleReady() {
      this.isReady = true;
      this.yt.getIframe?.()?.setAttribute('tabindex', '-1');

      // A newer load() may have arrived while the player was starting.
      const switching = this.videoId && this.loadedVideoId() !== this.videoId;
      if (switching) this.yt.cueVideoById({ videoId: this.videoId, startSeconds: 0 });

      this.emit('onReady', { videoReady: !switching });
    }

    loadedVideoId() {
      try {
        return new URL(this.yt.getVideoUrl()).searchParams.get('v');
      } catch {
        return null;
      }
    }

    // Our calls → YouTube's API
    play() { this.yt.playVideo(); }
    pause() { this.yt.pauseVideo(); }
    seekTo(seconds) { this.yt.seekTo(seconds, true); }
    getCurrentTime() { return this.yt?.getCurrentTime?.() ?? NaN; }
    getDuration() { return this.yt?.getDuration?.() ?? NaN; }
    getState() { return STATE_NAMES[this.yt?.getPlayerState?.()] ?? 'unstarted'; }

    destroy() {
      this.destroyed = true;
      this.isReady = false;
      try { this.yt?.destroy(); } catch { /* already gone */ }
      this.yt = null;
    }
  }

  return YouTubeAdapter;
});
