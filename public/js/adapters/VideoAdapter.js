/**
 * VideoAdapter.js — the interface every video website adapter implements
 *
 * One adapter per website (YouTube, Vimeo, ...). The adapter is the only code
 * that talks to that website's API:
 *
 *   room.js ── load / play / pause / seekTo ──►  adapter  ──►  website's API
 *   room.js ◄── onReady / onStateChange / onError ── adapter ◄──  website's events
 *
 * JavaScript has no `interface` keyword, so this base class plays that role:
 * every method a website must provide throws "not implemented" until the
 * adapter overrides it (the same idea as BaseCommand on the server).
 *
 * Link methods are static, so the server can use them without a player.
 * This file runs in the browser (window.VideoAdapter) and in Node (require).
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VideoAdapter = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** The only player states room.js ever sees, whatever the website. */
  const STATES = ['unstarted', 'playing', 'paused', 'buffering', 'ended', 'cued'];

  class VideoAdapter {
    // ── Links (static: no player needed, used by the server too) ─────────

    /** Short id of the website, e.g. 'youtube'. */
    static source = '';

    /** Name shown to people, e.g. 'YouTube'. */
    static label = '';

    /**
     * Read a link.
     * @param {string} url
     * @returns {{ source: string, videoId: string, kind: string } | null}
     *          null if this website can't play the link
     */
    static parse(url) {
      throw new Error(`${this.label || 'VideoAdapter'}.parse() is not implemented`);
    }

    /** True if this adapter can play the link. */
    static canHandle(url) {
      return this.parse(url) !== null;
    }

    /**
     * The URL to keep in the room state, or null if this website can't play it.
     * @param {string} url
     * @returns {string|null}
     */
    static normalize(url) {
      throw new Error(`${this.label || 'VideoAdapter'}.normalize() is not implemented`);
    }

    // ── Player: our calls → the website's API ───────────────────────────

    /**
     * @param {string} elementId  id of the element the player goes into
     * @param {object} events     our interface for the website's events:
     *   onReady({ videoReady })    player can take commands
     *   onStateChange(state)       state is one of VideoAdapter.STATES
     *   onError({ code, crashed }) crashed = the player died and must be rebuilt
     */
    constructor(elementId, events = {}) {
      this.elementId = elementId;
      this.events = events;
    }

    /** Website id of this player, e.g. 'youtube'. */
    get source() {
      return this.constructor.source;
    }

    /** Start, or switch to, a video. */
    load(videoId) { this.notImplemented('load'); }
    play() { this.notImplemented('play'); }
    pause() { this.notImplemented('pause'); }
    /** @param {number} seconds */
    seekTo(seconds) { this.notImplemented('seekTo'); }
    /** @returns {number} seconds, or NaN if not known yet */
    getCurrentTime() { this.notImplemented('getCurrentTime'); }
    /** @returns {number} seconds, or NaN if not known yet */
    getDuration() { this.notImplemented('getDuration'); }
    /** @returns {string} one of VideoAdapter.STATES */
    getState() { this.notImplemented('getState'); }
    /** Remove the player from the page. */
    destroy() { this.notImplemented('destroy'); }

    isPlaying() {
      return this.getState() === 'playing';
    }

    // ── The website's events → our interface ────────────────────────────

    /** Pass an event on to room.js, e.g. emit('onStateChange', 'playing'). */
    emit(eventName, data) {
      this.events[eventName]?.(data);
    }

    notImplemented(method) {
      throw new Error(`${this.constructor.label || 'VideoAdapter'}.${method}() is not implemented`);
    }
  }

  VideoAdapter.STATES = STATES;
  return VideoAdapter;
});
