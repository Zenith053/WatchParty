/**
 * tests/adapters.test.js
 * The VideoAdapter interface, the YouTube adapter and the adapter registry.
 */
'use strict';

// The commands import the Redis-backed stores; these tests only call validate().
jest.mock('../server/stateStore', () => ({}));
jest.mock('../server/queueService', () => ({}));

const VideoAdapter = require('../public/js/adapters/VideoAdapter');
const YouTubeAdapter = require('../public/js/adapters/YouTubeAdapter');
const VideoAdapters = require('../public/js/adapters/adapters');
const { normaliseUrl, isSupportedVideoUrl } = require('../server/urlUtils');

const ID = 'dQw4w9WgXcQ';

describe('VideoAdapter interface', () => {
  test('methods a website must provide throw until overridden', () => {
    class HalfDone extends VideoAdapter {
      static label = 'HalfDone';
    }
    const player = new HalfDone('frame');
    expect(() => HalfDone.parse('https://x.test')).toThrow('HalfDone.parse() is not implemented');
    expect(() => player.play()).toThrow('HalfDone.play() is not implemented');
    expect(() => player.seekTo(5)).toThrow('HalfDone.seekTo() is not implemented');
  });

  test('emit() passes a website event on to our handlers', () => {
    const onStateChange = jest.fn();
    const player = new VideoAdapter('frame', { onStateChange });
    player.emit('onStateChange', 'playing');
    player.emit('onError', { code: 1 }); // no handler given: ignored
    expect(onStateChange).toHaveBeenCalledWith('playing');
  });

  test('every registered adapter extends VideoAdapter and names its website', () => {
    for (const Adapter of VideoAdapters.list) {
      expect(Adapter.prototype).toBeInstanceOf(VideoAdapter);
      expect(Adapter.source).toMatch(/^[a-z]+$/);
      expect(new Adapter('frame').source).toBe(Adapter.source);
    }
  });
});

describe('YouTubeAdapter.parse()', () => {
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
    expect(YouTubeAdapter.parse(url)).toEqual({ source: 'youtube', videoId: ID, kind });
    expect(YouTubeAdapter.canHandle(url)).toBe(true);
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
    expect(YouTubeAdapter.parse(url)).toBeNull();
    expect(YouTubeAdapter.canHandle(url)).toBe(false);
  });
});

describe('YouTubeAdapter.normalize()', () => {
  test('normal videos become the privacy-enhanced embed URL', () => {
    expect(YouTubeAdapter.normalize(`https://youtu.be/${ID}`))
      .toBe(`https://www.youtube-nocookie.com/embed/${ID}?enablejsapi=1&rel=0`);
  });

  test('Shorts keep a /shorts/ URL so clients know to show them upright', () => {
    expect(YouTubeAdapter.normalize(`https://m.youtube.com/shorts/${ID}?feature=share`))
      .toBe(`https://www.youtube.com/shorts/${ID}`);
  });

  test('normalizing twice gives the same URL', () => {
    const once = YouTubeAdapter.normalize(`https://youtube.com/shorts/${ID}`);
    expect(YouTubeAdapter.normalize(once)).toBe(once);
    expect(YouTubeAdapter.parse(once).kind).toBe('short');
  });

  test('returns null for links it cannot play', () => {
    expect(YouTubeAdapter.normalize('https://vimeo.com/12345')).toBeNull();
  });
});

describe('YouTubeAdapter player', () => {
  // A stand-in for YouTube's IFrame API, so the adapter can run in Node.
  function fakeYouTube({ loaded }) {
    const made = [];
    class Player {
      constructor(elementId, options) {
        this.options = options;
        this.state = -1;
        made.push(this);
      }
      playVideo() { this.state = 1; }
      pauseVideo() { this.state = 2; }
      getPlayerState() { return this.state; }
      getVideoUrl() { return `https://www.youtube.com/watch?v=${this.options.videoId}`; }
    }
    global.window = { YT: { loaded: loaded ? 1 : 0, Player } };
    global.location = { origin: 'http://localhost' };
    return made;
  }

  // A fresh copy of the adapter each time, so its ready-Promise starts empty.
  function freshAdapter() {
    let Adapter;
    jest.isolateModules(() => { Adapter = require('../public/js/adapters/YouTubeAdapter'); });
    return Adapter;
  }

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  afterEach(() => {
    delete global.window;
    delete global.location;
  });

  test('creates the player at once if YouTube already loaded (the reload case)', async () => {
    const made = fakeYouTube({ loaded: true });
    new (freshAdapter())('frame').load(ID);
    await flush();
    expect(made).toHaveLength(1);
  });

  test('waits for YouTube\'s ready call if it has not loaded yet', async () => {
    const made = fakeYouTube({ loaded: false });
    new (freshAdapter())('frame').load(ID);
    await flush();
    expect(made).toHaveLength(0);

    window.onYouTubeIframeAPIReady(); // YouTube's one-time signal
    await flush();
    expect(made).toHaveLength(1);
  });

  test('turns YouTube\'s events and states into ours', async () => {
    const made = fakeYouTube({ loaded: true });
    const events = { onReady: jest.fn(), onStateChange: jest.fn(), onError: jest.fn() };
    const player = new (freshAdapter())('frame', events);
    player.load(ID);
    await flush();

    const yt = made[0];
    yt.options.events.onReady();
    yt.options.events.onStateChange({ data: 3 });
    yt.options.events.onError({ data: 5 });
    yt.options.events.onError({ data: 150 });

    expect(events.onReady).toHaveBeenCalledWith({ videoReady: true });
    expect(events.onStateChange).toHaveBeenCalledWith('buffering');
    expect(events.onError).toHaveBeenCalledWith({ code: 5, crashed: true });
    expect(events.onError).toHaveBeenCalledWith({ code: 150, crashed: false });

    player.play();
    expect(player.getState()).toBe('playing');
    expect(player.isPlaying()).toBe(true);
    player.pause();
    expect(player.getState()).toBe('paused');
  });
});

describe('VideoAdapters registry', () => {
  test('finds the YouTube adapter for YouTube links', () => {
    expect(VideoAdapters.find(`https://www.youtube.com/shorts/${ID}`)).toBe(YouTubeAdapter);
    expect(VideoAdapters.get('youtube')).toBe(YouTubeAdapter);
    expect(VideoAdapters.parse(`https://youtu.be/${ID}`)).toEqual({ source: 'youtube', videoId: ID, kind: 'video' });
  });

  test('returns null when no adapter knows the website', () => {
    expect(VideoAdapters.find('https://vimeo.com/12345')).toBeNull();
    expect(VideoAdapters.get('vimeo')).toBeNull();
    expect(VideoAdapters.parse('https://vimeo.com/12345')).toBeNull();
    expect(VideoAdapters.normalize('https://vimeo.com/12345')).toBeNull();
    expect(VideoAdapters.isSupported('https://vimeo.com/12345')).toBe(false);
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
