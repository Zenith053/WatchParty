/**
 * tests/videoSources.test.js
 * Unit tests for the video URL adapters (Adapter pattern) and their registry.
 */
'use strict';

// The commands import the Redis-backed stores; these tests only call validate().
jest.mock('../server/stateStore', () => ({}));
jest.mock('../server/queueService', () => ({}));

const YouTubeSource = require('../public/js/sources/youtubeSource');
const VideoSources = require('../public/js/sources/videoSources');
const { normaliseUrl, isSupportedVideoUrl } = require('../server/urlUtils');

const ID = 'dQw4w9WgXcQ';

describe('YouTubeSource.parse()', () => {
  test.each([
    ['normal watch URL', `https://www.youtube.com/watch?v=${ID}`, 'video'],
    ['watch URL with extra params', `https://youtube.com/watch?v=${ID}&t=120`, 'video'],
    ['mobile watch URL', `https://m.youtube.com/watch?v=${ID}`, 'video'],
    ['youtu.be link', `https://youtu.be/${ID}?si=share`, 'video'],
    ['embed URL', `https://www.youtube-nocookie.com/embed/${ID}?enablejsapi=1&rel=0`, 'video'],
    ['Short', `https://www.youtube.com/shorts/${ID}`, 'short'],
    ['Short with share param', `https://youtube.com/shorts/${ID}?feature=share`, 'short'],
    ['mobile Short', `https://m.youtube.com/shorts/${ID}`, 'short'],
    ['Short with trailing slash', `https://www.youtube.com/shorts/${ID}/`, 'short'],
  ])('reads a %s', (_name, url, kind) => {
    expect(YouTubeSource.parse(url)).toEqual({ source: 'youtube', videoId: ID, kind });
    expect(YouTubeSource.canHandle(url)).toBe(true);
  });

  test.each([
    ['channel page', 'https://www.youtube.com/channel/UCxyz'],
    ['Shorts page with no id', 'https://www.youtube.com/shorts/'],
    ['Short with an extra path part', `https://www.youtube.com/shorts/${ID}/extra`],
    ['look-alike host', `https://youtube.com.evil.com/shorts/${ID}`],
    ['HTML in the id', 'https://www.youtube.com/shorts/%3Cimg%20src%3Dx%3E'],
    ['javascript: URL', `javascript:alert(1)//youtube.com/shorts/${ID}`],
    ['other website', 'https://vimeo.com/12345'],
    ['not a URL', 'not-a-url'],
    ['empty string', ''],
  ])('rejects a %s', (_name, url) => {
    expect(YouTubeSource.parse(url)).toBeNull();
    expect(YouTubeSource.canHandle(url)).toBe(false);
  });
});

describe('YouTubeSource.normalize()', () => {
  test('normal videos become the privacy-enhanced embed URL', () => {
    expect(YouTubeSource.normalize(`https://youtu.be/${ID}`))
      .toBe(`https://www.youtube-nocookie.com/embed/${ID}?enablejsapi=1&rel=0`);
  });

  test('Shorts keep a /shorts/ URL so clients know to show them upright', () => {
    expect(YouTubeSource.normalize(`https://m.youtube.com/shorts/${ID}?feature=share`))
      .toBe(`https://www.youtube.com/shorts/${ID}`);
  });

  test('normalizing twice gives the same URL', () => {
    const once = YouTubeSource.normalize(`https://youtube.com/shorts/${ID}`);
    expect(YouTubeSource.normalize(once)).toBe(once);
    expect(YouTubeSource.parse(once).kind).toBe('short');
  });

  test('returns null for links it cannot play', () => {
    expect(YouTubeSource.normalize('https://vimeo.com/12345')).toBeNull();
  });
});

describe('VideoSources registry', () => {
  test('picks the YouTube adapter for YouTube links', () => {
    expect(VideoSources.findSource(`https://www.youtube.com/shorts/${ID}`)).toBe(YouTubeSource);
  });

  test('returns null when no adapter knows the website', () => {
    expect(VideoSources.findSource('https://vimeo.com/12345')).toBeNull();
    expect(VideoSources.parse('https://vimeo.com/12345')).toBeNull();
    expect(VideoSources.normalize('https://vimeo.com/12345')).toBeNull();
    expect(VideoSources.isSupported('https://vimeo.com/12345')).toBe(false);
  });

  test('every adapter has the same interface', () => {
    for (const adapter of VideoSources.adapters) {
      expect(typeof adapter.name).toBe('string');
      expect(typeof adapter.canHandle).toBe('function');
      expect(typeof adapter.parse).toBe('function');
      expect(typeof adapter.normalize).toBe('function');
    }
  });
});

describe('server urlUtils uses the registry', () => {
  test('normaliseUrl keeps Shorts as Shorts', () => {
    expect(normaliseUrl(`https://youtube.com/shorts/${ID}?feature=share`))
      .toBe(`https://www.youtube.com/shorts/${ID}`);
  });

  test('isSupportedVideoUrl accepts Shorts and rejects unknown websites', () => {
    expect(isSupportedVideoUrl(`https://www.youtube.com/shorts/${ID}`)).toBe(true);
    expect(isSupportedVideoUrl('https://vimeo.com/12345')).toBe(false);
  });
});

describe('commands accept Shorts and reject unknown websites', () => {
  const LoadCommand = require('../server/commands/LoadCommand');
  const QueueAddCommand = require('../server/commands/QueueAddCommand');
  const hostCtx = { roomId: 'r1', userId: 'u1', userRole: 'host' };

  test('LOAD accepts a Short', () => {
    const cmd = new LoadCommand(hostCtx);
    expect(cmd.validate({ url: `https://www.youtube.com/shorts/${ID}` })).toEqual({ valid: true });
  });

  test('LOAD rejects a website we have no adapter for', () => {
    const cmd = new LoadCommand(hostCtx);
    expect(cmd.validate({ url: 'https://vimeo.com/12345' }).valid).toBe(false);
  });

  test('QUEUE_ADD accepts a Short', () => {
    const cmd = new QueueAddCommand({ ...hostCtx, userRole: 'guest' });
    expect(cmd.validate({ url: `https://youtube.com/shorts/${ID}?feature=share` })).toEqual({ valid: true });
  });
});
