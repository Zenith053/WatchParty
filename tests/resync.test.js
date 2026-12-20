/**
 * tests/resync.test.js
 * A lost Pub/Sub message must not leave a client wrong for more than 5 seconds.
 */
'use strict';

jest.mock('../server/RedisClient', () => {
  const { EventEmitter } = require('events');
  const sub = Object.assign(new EventEmitter(), { subscribe: async () => {}, unsubscribe: async () => {} });
  return { redis: require('./helpers/fakeRedis'), createSub: () => sub, sub };
});
jest.mock('../server/db', () => ({ query: async () => ({ rows: [] }) }));

const { EventEmitter } = require('events');
const fakeRedis = require('./helpers/fakeRedis');
const { sub } = require('../server/RedisClient');
const { setState } = require('../server/stateStore');
const { handleConnection, startResync } = require('../server/syncService');

// Let the pending promises finish; setImmediate is not faked below.
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

async function joinRoom(roomId, userId) {
  const ws = Object.assign(new EventEmitter(), { readyState: 1, sent: [] });
  ws.send = (text) => ws.sent.push(JSON.parse(text));
  ws.states = () => ws.sent.filter((m) => m.type === 'STATE');
  handleConnection(ws);
  ws.emit('message', JSON.stringify({ type: 'JOIN', roomId, userId, role: 'guest' }));
  await settle();
  return ws;
}

let guest;
beforeAll(async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  fakeRedis.publish = async () => 0; // every Pub/Sub message is lost
  startResync();
  guest = await joinRoom('room', 'guest');
});
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
beforeEach(() => { guest.sent.length = 0; });

test('sends nothing while no video is loaded', async () => {
  jest.advanceTimersByTime(5000);
  await settle();
  expect(guest.states()).toHaveLength(0);
});

test('a client gets the saved state within 5 seconds', async () => {
  await setState('room', { url: 'video-1', position: 47, status: 'paused' });
  jest.advanceTimersByTime(5000);
  await settle();
  expect(guest.states()).toHaveLength(1);
  expect(guest.states()[0]).toMatchObject({ url: 'video-1', effectivePosition: 47, status: 'paused' });
});

test('a client gets the state at once when the Pub/Sub connection comes back', async () => {
  sub.emit('ready');
  await settle();
  expect(guest.states()).toHaveLength(1);
});

test('a Redis error does not stop later resyncs', async () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const read = jest.spyOn(fakeRedis, 'hgetall').mockRejectedValue(new Error('Redis down'));
  jest.advanceTimersByTime(5000);
  await settle();
  expect(guest.states()).toHaveLength(0);
  expect(error).toHaveBeenCalled();

  read.mockRestore();
  jest.advanceTimersByTime(5000);
  await settle();
  expect(guest.states()).toHaveLength(1);
});
