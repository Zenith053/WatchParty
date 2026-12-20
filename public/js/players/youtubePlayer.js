/**
 * youtubePlayer.js — Player adapter for the YouTube IFrame player
 *
 * A "player adapter" wraps one website's video player behind the same small
 * interface, so room.js can drive any website's player the same way:
 *
 *   new Player(elementId, { onReady, onStateChange, onError })
 *   load(videoId)             start (or switch to) a video
 *   play() / pause()
 *   seekTo(seconds)
 *   getCurrentTime() / getDuration()   in seconds
 *   getState()                one of PLAYER_STATES below
 *   isPlaying()
 *   destroy()
 *
 * Callbacks:
 *   onReady({ videoReady })   the player can take commands. videoReady is false
 *                             if it is still switching to a newer video.
 *   onStateChange(state)      state is one of PLAYER_STATES
 *   onError({ code, crashed }) crashed = the player itself died and must be
 *                             rebuilt (YouTube error 5); otherwise the video
 *                             cannot be played.
 *
 * Every adapter registers itself in window.VideoPlayers under the same name
 * as its URL adapter (see /js/sources/), here 'youtube'.
 */
(function () {
  'use strict';

  // Resolves once the YouTube IFrame API is ready. On a reload the cached API
  // script can finish before this file runs, so also check YT.loaded.
  const apiReady = new Promise((resolve) => {
    if (window.YT && window.YT.loaded) resolve();
    else window.onYouTubeIframeAPIReady = resolve;
  });

  // YouTube's numeric states → our own state names.
  const PLAYER_STATES = {
    [-1]: 'unstarted',
    0: 'ended',
    1: 'playing',
    2: 'paused',
    3: 'buffering',
    5: 'cued',
  };

  class YouTubePlayer {
    constructor(elementId, callbacks = {}) {
      this.source = 'youtube';
      this.elementId = elementId;
      this.callbacks = callbacks;
      this.yt = null;          // the YT.Player, created once the API is ready
      this.isReady = false;
      this.videoId = null;     // the newest video asked for
      this.destroyed = false;
    }

    load(videoId) {
      this.videoId = videoId;
      if (!this.yt) {
        apiReady.then(() => this.create());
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
        events: {
          onReady: () => this.handleReady(),
          onStateChange: (event) => this.callbacks.onStateChange?.(PLAYER_STATES[event.data] ?? 'unknown'),
          onError: (event) => this.callbacks.onError?.({ code: event.data, crashed: event.data === 5 }),
        },
      });
    }

    handleReady() {
      this.isReady = true;
      this.yt.getIframe?.()?.setAttribute('tabindex', '-1');

      // A newer load() may have arrived while the player was starting.
      const switching = this.videoId && this.loadedVideoId() !== this.videoId;
      if (switching) this.yt.cueVideoById({ videoId: this.videoId, startSeconds: 0 });

      this.callbacks.onReady?.({ videoReady: !switching });
    }

    loadedVideoId() {
      try {
        return new URL(this.yt.getVideoUrl()).searchParams.get('v');
      } catch {
        return null;
      }
    }

    play() { this.yt.playVideo(); }
    pause() { this.yt.pauseVideo(); }
    seekTo(seconds) { this.yt.seekTo(seconds, true); }
    getCurrentTime() { return this.yt?.getCurrentTime?.() ?? NaN; }
    getDuration() { return this.yt?.getDuration?.() ?? NaN; }
    getState() { return PLAYER_STATES[this.yt?.getPlayerState?.()] ?? 'unstarted'; }
    isPlaying() { return this.getState() === 'playing'; }

    destroy() {
      this.destroyed = true;
      this.isReady = false;
      try { this.yt?.destroy(); } catch { /* already gone */ }
      this.yt = null;
    }
  }

  window.VideoPlayers = window.VideoPlayers || {};
  window.VideoPlayers.youtube = YouTubePlayer;
})();
