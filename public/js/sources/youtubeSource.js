/**
 * youtubeSource.js — URL adapter for YouTube (normal videos and Shorts)
 *
 * A "source adapter" knows how to read one website's links. Every adapter
 * has the same shape, so the rest of the app never needs to know which
 * website a link came from:
 *
 *   name            short id of the website, e.g. 'youtube'
 *   canHandle(url)  true if this adapter can play the link
 *   parse(url)      { source, videoId, kind } or null
 *   normalize(url)  the URL we store in the room state, or null
 *
 * This file runs in the browser (as window.YouTubeSource) and in Node
 * (require), so the server and the client read links the same way.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.YouTubeSource = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HOSTS = new Set([
    'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
    'www.youtube-nocookie.com', 'youtu.be',
  ]);

  // Letters, digits, _ and - only. Real ids are 11 characters, but we keep
  // the rule loose so old links and tests keep working. It still blocks
  // anything that could be HTML or script.
  const ID_PATTERN = /^[\w-]+$/;

  /**
   * Read a YouTube link.
   *   https://www.youtube.com/watch?v=ID       → { videoId: ID, kind: 'video' }
   *   https://youtu.be/ID                      → { videoId: ID, kind: 'video' }
   *   https://www.youtube-nocookie.com/embed/ID → { videoId: ID, kind: 'video' }
   *   https://www.youtube.com/shorts/ID        → { videoId: ID, kind: 'short' }
   *
   * @param {string} raw
   * @returns {{ source: 'youtube', videoId: string, kind: 'video'|'short' } | null}
   */
  function parse(raw) {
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

  function canHandle(raw) {
    return parse(raw) !== null;
  }

  /**
   * The URL we keep in the room state. Normal videos use the privacy-enhanced
   * embed URL (as before). Shorts keep their /shorts/ URL so every client can
   * tell it is a Short and show it upright.
   *
   * @param {string} raw
   * @returns {string|null}
   */
  function normalize(raw) {
    const video = parse(raw);
    if (!video) return null;
    if (video.kind === 'short') return `https://www.youtube.com/shorts/${video.videoId}`;
    return `https://www.youtube-nocookie.com/embed/${video.videoId}?enablejsapi=1&rel=0`;
  }

  return { name: 'youtube', label: 'YouTube', canHandle, parse, normalize };
});
