/**
 * tests/stateStore.test.js
 * Unit tests for stateStore.js (NFR-01 Sync Latency, NFR-03 Fault Tolerance)
 * Redis is the only copy of playback state, so every server must agree.
 */
'use strict';

jest.mock('../server/RedisClient', () => ({ redis: require('./helpers/fakeRedis') }));

const fakeRedis = require('./helpers/fakeRedis');
const { setState, getState, deleteState, StateStore } = require('../server/stateStore');

beforeEach(() => fakeRedis.flushall());

describe('stateStore: setState + getState', () => {
  test('stores and retrieves a snapshot', async () => {
    await setState('room-ss-1', { url: 'https://example.com/v1', position: 10, status: 'playing' });
    const snap = await getState('room-ss-1');
    expect(snap).toMatchObject({
      url: 'https://example.com/v1',
      position: 10,
      status: 'playing',
    });
    expect(snap.updatedAt).toBeDefined();
  });

  test('merges partial updates with existing state', async () => {
    await setState('room-ss-2', { url: 'https://example.com/v2', position: 0, status: 'paused' });
    await setState('room-ss-2', { position: 42, status: 'playing' });
    const snap = await getState('room-ss-2');
    expect(snap.url).toBe('https://example.com/v2'); // preserved from first write
    expect(snap.position).toBe(42);                  // updated
    expect(snap.status).toBe('playing');              // updated
  });

  test('returns null for unknown roomId', async () => {
    const snap = await getState('room-nonexistent');
    expect(snap).toBeNull();
  });

  test('updatedAt timestamp is refreshed on each write', async () => {
    await setState('room-ss-3', { position: 0 });
    const snap1 = await getState('room-ss-3');
    await new Promise((r) => setTimeout(r, 15));
    await setState('room-ss-3', { position: 5 });
    const snap2 = await getState('room-ss-3');
    expect(new Date(snap2.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(snap1.updatedAt).getTime()
    );
  });
});

describe('stateStore: version', () => {
  test('goes up on every write', async () => {
    const first = await setState('room', { position: 1 });
    const second = await setState('room', { position: 2 });
    expect(second.version).toBe(first.version + 1);
  });

  test('is still higher after Redis loses its data', async () => {
    const before = await setState('room', { position: 1 });
    await new Promise((r) => setTimeout(r, 15));
    await fakeRedis.flushall();
    const after = await setState('room', { position: 2 });
    expect(after.version).toBeGreaterThan(before.version);
  });
});

describe('stateStore: deleteState', () => {
  test('removes state for a room', async () => {
    await setState('room-ss-del', { url: 'x', position: 0, status: 'paused' });
    expect(await getState('room-ss-del')).not.toBeNull();
    await deleteState('room-ss-del');
    expect(await getState('room-ss-del')).toBeNull();
  });

  test('deleteState on non-existent room does not throw', async () => {
    await expect(deleteState('room-never-existed')).resolves.not.toThrow();
  });
});

// Each StateStore below stands for one server process. They share only Redis.
describe('stateStore: two servers, one room', () => {
  let serverA;
  let serverB;
  beforeEach(() => {
    serverA = new StateStore();
    serverB = new StateStore();
  });

  test('server B sees a seek made on server A, even after reading earlier', async () => {
    await serverA.setState('room', { url: 'video-1', position: 0, status: 'paused' });
    await serverB.getState('room'); // B has now read the old position once

    await serverA.setState('room', { position: 600, status: 'playing' });

    expect(await serverB.getState('room')).toMatchObject({ position: 600, status: 'playing' });
  });

  test('pressing play on server B does not bring back the old video', async () => {
    await serverA.setState('room', { url: 'video-1', position: 0, status: 'paused' });
    await serverB.getState('room');
    await serverA.setState('room', { url: 'video-2', position: 0, status: 'paused' });

    await serverB.setState('room', { position: 5, status: 'playing' });

    expect(await serverA.getState('room')).toMatchObject({ url: 'video-2', position: 5 });
    expect(await new StateStore().getState('room')).toMatchObject({ url: 'video-2', position: 5 });
  });
});

describe('stateStore: Redis failures', () => {
  afterEach(() => jest.restoreAllMocks());

  // Redis is required, so a failure must reach the caller instead of returning stale data.
  test('getState passes the error on', async () => {
    jest.spyOn(fakeRedis, 'hgetall').mockRejectedValue(new Error('Redis down'));
    await expect(getState('room')).rejects.toThrow('Redis down');
  });

  test('setState passes the error on', async () => {
    jest.spyOn(fakeRedis, 'multi').mockImplementation(() => { throw new Error('Redis down'); });
    await expect(setState('room', { position: 1 })).rejects.toThrow('Redis down');
  });
});
