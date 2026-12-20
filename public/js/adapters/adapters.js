/**
 * adapters.js — registry of video website adapters
 *
 * The rest of the app asks this registry, never a website's adapter by name.
 * To support a new website: write one class that extends VideoAdapter
 * (see YouTubeAdapter.js), add it to both lists below, and add its script
 * tag to room.html.
 *
 * Runs in the browser (window.VideoAdapters) and in Node (require).
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory([require('./YouTubeAdapter')]);
  } else {
    root.VideoAdapters = factory([root.YouTubeAdapter]);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (list) {
  'use strict';

  /** The adapter class that can play this link, or null. */
  function find(url) {
    return list.find((Adapter) => Adapter.canHandle(url)) ?? null;
  }

  /** The adapter class for a website id such as 'youtube', or null. */
  function get(source) {
    return list.find((Adapter) => Adapter.source === source) ?? null;
  }

  /** { source, videoId, kind } for a supported link, or null. */
  function parse(url) {
    return find(url)?.parse(url) ?? null;
  }

  /** The URL to keep in the room state, or null if no adapter knows the link. */
  function normalize(url) {
    return find(url)?.normalize(url) ?? null;
  }

  function isSupported(url) {
    return find(url) !== null;
  }

  return { list, find, get, parse, normalize, isSupported };
});
