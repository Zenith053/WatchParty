/**
 * videoSources.js — Registry of URL adapters (one per website)
 *
 * The rest of the app asks this registry "what is this link?" and never
 * talks to a website-specific adapter directly. To support a new website,
 * write a new adapter with the same shape as youtubeSource.js and add it to
 * the list below (both the Node and the browser line).
 *
 * Runs in the browser (as window.VideoSources) and in Node (require).
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory([require('./youtubeSource')]);
  } else {
    root.VideoSources = factory([root.YouTubeSource]);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (adapters) {
  'use strict';

  /** The first adapter that can play this link, or null. */
  function findSource(url) {
    return adapters.find((adapter) => adapter.canHandle(url)) ?? null;
  }

  /** { source, videoId, kind } for a supported link, or null. */
  function parse(url) {
    const adapter = findSource(url);
    return adapter ? adapter.parse(url) : null;
  }

  /** The URL to store in the room state, or null if no adapter knows it. */
  function normalize(url) {
    const adapter = findSource(url);
    return adapter ? adapter.normalize(url) : null;
  }

  function isSupported(url) {
    return findSource(url) !== null;
  }

  return { adapters, findSource, parse, normalize, isSupported };
});
