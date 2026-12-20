/**
 * Small in-memory stand-in for Redis, so unit tests don't need a real server.
 * It copies only the commands our code uses, and like real Redis it stores text:
 * a position written as 600 comes back as "600".
 *
 * Usage:
 *   jest.mock('../server/RedisClient', () => ({ redis: require('./helpers/fakeRedis') }));
 *   beforeEach(() => fakeRedis.flushall());
 */
'use strict';

const data = new Map();
const text = (v) => String(v ?? '');
// Redis list indexes are inclusive, and negative ones count from the end.
const range = (list, start, stop) => {
  const from = start < 0 ? Math.max(list.length + start, 0) : start;
  const to = stop < 0 ? list.length + stop : stop;
  return list.slice(from, to + 1);
};

const commands = {
  // Hashes
  // Accepts hset(key, { field: value }) and hset(key, field, value)
  hset(key, fields, value) {
    if (typeof fields === 'string') fields = { [fields]: value };
    const hash = data.get(key) ?? {};
    for (const [k, v] of Object.entries(fields)) hash[k] = text(v);
    data.set(key, hash);
    return 1;
  },
  hsetnx(key, field, value) {
    if (data.get(key)?.[field] !== undefined) return 0;
    data.set(key, { ...(data.get(key) ?? {}), [field]: text(value) });
    return 1;
  },
  hincrby(key, field, by) {
    const next = Number(data.get(key)?.[field] ?? 0) + Number(by);
    data.set(key, { ...(data.get(key) ?? {}), [field]: text(next) });
    return next;
  },
  hget: (key, field) => data.get(key)?.[field] ?? null,
  hlen: (key) => Object.keys(data.get(key) ?? {}).length,
  hgetall: (key) => ({ ...(data.get(key) ?? {}) }),

  // Lists
  rpush(key, value) {
    const list = [...(data.get(key) ?? []), text(value)];
    data.set(key, list);
    return list.length;
  },
  ltrim(key, start, stop) { data.set(key, range(data.get(key) ?? [], start, stop)); return 'OK'; },
  lrange: (key, start, stop) => range(data.get(key) ?? [], start, stop),

  // Keys
  del: (key) => (data.delete(key) ? 1 : 0),
  expire: (key) => (data.has(key) ? 1 : 0),
  flushall() { data.clear(); return 'OK'; },
};

const fakeRedis = { status: 'ready' };
for (const [name, run] of Object.entries(commands)) {
  fakeRedis[name] = async (...args) => run(...args); // real Redis calls are async too
}

// multi(): queue commands, then run them together. exec() gives [[error, result], ...]
fakeRedis.multi = () => {
  const queue = [];
  const tx = { exec: async () => queue.map(([name, args]) => [null, commands[name](...args)]) };
  for (const name of Object.keys(commands)) {
    tx[name] = (...args) => { queue.push([name, args]); return tx; };
  }
  return tx;
};

module.exports = fakeRedis;
