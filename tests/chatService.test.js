/**
 * tests/chatService.test.js
 * Unit tests for the extracted ChatService class (Design Smell #3 + #5 fix)
 */
'use strict';

jest.mock('../server/RedisClient', () => ({ redis: require('./helpers/fakeRedis') }));

const fakeRedis = require('./helpers/fakeRedis');
const ChatService = require('../server/ChatService');

describe('ChatService', () => {
  let chatService;

  beforeEach(async () => {
    await fakeRedis.flushall(); // start every test with empty history
    chatService = new ChatService();
  });

  describe('append()', () => {
    test('creates history array for new room', async () => {
      await chatService.append('room-1', { type: 'CHAT_MSG', text: 'hello' });
      expect(await chatService.getHistory('room-1')).toHaveLength(1);
      expect((await chatService.getHistory('room-1'))[0].text).toBe('hello');
    });

    test('appends to existing room history', async () => {
      await chatService.append('room-1', { text: 'msg1' });
      await chatService.append('room-1', { text: 'msg2' });
      await chatService.append('room-1', { text: 'msg3' });
      expect(await chatService.getHistory('room-1')).toHaveLength(3);
    });

    test('caps history at MAX_HISTORY (200)', async () => {
      for (let i = 0; i < 210; i++) {
        await chatService.append('room-1', { text: `msg-${i}` });
      }
      const history = await chatService.getHistory('room-1');
      expect(history).toHaveLength(ChatService.MAX_HISTORY);
      // Oldest messages should have been shifted out
      expect(history[0].text).toBe('msg-10');
      expect(history[history.length - 1].text).toBe('msg-209');
    });

    test('maintains separate histories for different rooms', async () => {
      await chatService.append('room-a', { text: 'a-msg' });
      await chatService.append('room-b', { text: 'b-msg' });
      expect(await chatService.getHistory('room-a')).toHaveLength(1);
      expect(await chatService.getHistory('room-b')).toHaveLength(1);
      expect((await chatService.getHistory('room-a'))[0].text).toBe('a-msg');
      expect((await chatService.getHistory('room-b'))[0].text).toBe('b-msg');
    });
  });

  describe('getHistory()', () => {
    test('returns empty array for unknown room', async () => {
      expect(await chatService.getHistory('nonexistent')).toEqual([]);
    });

    test('returns the correct messages', async () => {
      await chatService.append('room-1', { type: 'CHAT_MSG', text: 'hi' });
      await chatService.append('room-1', { type: 'CHAT_REACTION', emoji: '🔥' });
      const history = await chatService.getHistory('room-1');
      expect(history).toHaveLength(2);
      expect(history[0].type).toBe('CHAT_MSG');
      expect(history[1].type).toBe('CHAT_REACTION');
    });
  });

  describe('clear()', () => {
    test('removes history for a specific room', async () => {
      await chatService.append('room-1', { text: 'msg' });
      await chatService.append('room-2', { text: 'msg' });
      await chatService.clear('room-1');
      expect(await chatService.getHistory('room-1')).toEqual([]);
      expect(await chatService.getHistory('room-2')).toHaveLength(1);
    });

    test('no-op for unknown room', async () => {
      await expect(chatService.clear('nonexistent')).resolves.not.toThrow();
    });
  });

  describe('reset()', () => {
    // History now lives in Redis, shared by every server, so one server must not wipe it.
    test('leaves shared history alone', async () => {
      await chatService.append('room-1', { text: 'msg' });
      await chatService.reset();
      expect(await chatService.getHistory('room-1')).toHaveLength(1);
    });
  });

  describe('MAX_HISTORY', () => {
    test('static constant is 200', () => {
      expect(ChatService.MAX_HISTORY).toBe(200);
    });
  });
});
