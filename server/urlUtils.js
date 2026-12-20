/**
 * urlUtils.js — Video URL helpers for the server
 *
 * Extracted from syncService.js and LoadCommand.js to eliminate
 * duplicated normaliseUrl() logic (Design Smell #4 — Type-1 Clone).
 *
 * The website-specific rules live in the video adapters under
 * public/js/adapters/. The browser loads the same files, so the server and
 * the client always agree on what a link means. This file only asks the
 * adapter registry (static link methods; no player runs on the server).
 */
'use strict';

const VideoAdapters = require('../public/js/adapters/adapters');
const YouTubeAdapter = require('../public/js/adapters/YouTubeAdapter');

/**
 * Turn a pasted link into the URL we store in the room state.
 *   - supported link (e.g. YouTube watch, youtu.be, Shorts) → its adapter's URL
 *   - any other valid URL → returned unchanged
 *   - not a URL at all    → null
 *
 * @param {string} raw  The raw video URL
 * @returns {string|null}
 */
function normaliseUrl(raw) {
  try {
    new URL(raw);
  } catch {
    return null;
  }
  return VideoAdapters.normalize(raw) ?? raw;
}

/**
 * Can one of our adapters play this link?
 *
 * @param {string} raw
 * @returns {boolean}
 */
function isSupportedVideoUrl(raw) {
  return VideoAdapters.isSupported(raw);
}

/**
 * Is this a link to a YouTube video (or Short) that our player can open?
 * Kept for older callers; new code should use isSupportedVideoUrl().
 *
 * @param {string} raw
 * @returns {boolean}
 */
function isYouTubeVideoUrl(raw) {
  return YouTubeAdapter.canHandle(raw);
}

module.exports = { normaliseUrl, isSupportedVideoUrl, isYouTubeVideoUrl };
