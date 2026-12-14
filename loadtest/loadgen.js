/**
 * Load generator. Config comes from the CFG env var (JSON):
 *   targets[]  ws://host:port per app instance
 *   rooms, members          clients = rooms * members
 *   active                  members per room that send (closed loop: 1 outstanding op each)
 *   rate                    >0 = open loop, ops/s per room (latency is then meaningful)
 *   placement               'spread' = round-robin LB, members of a room land on different instances
 *                           'sticky' = room-affinity LB, a room lives on one instance
 *   warmup, duration (s), workers
 * Op mix per sender: 80% CHAT_MSG, 10% SYNC_REQUEST, 10% SEEK (host) / CHAT_MSG (others)
 */
'use strict';
const cluster = require('cluster');
const WebSocket = require('ws');
const cfg = JSON.parse(process.env.CFG);
const OP_TIMEOUT = 5000;
const now = () => Number(process.hrtime.bigint()) / 1e6;

if (cluster.isPrimary) {
  const ws = [];
  let ready = 0; const results = [];
  for (let i = 0; i < cfg.workers; i++) {
    const w = cluster.fork({ W: i });
    ws.push(w);
    w.on('message', (m) => {
      if (m.ready && ++ready === cfg.workers) {
        ws.forEach((x) => x.send('go'));
        setTimeout(() => { console.log('MEASURE_START'); ws.forEach((x) => x.send('start')); }, cfg.warmup * 1000);
        setTimeout(() => { console.log('MEASURE_END'); ws.forEach((x) => x.send('stop')); }, (cfg.warmup + cfg.duration) * 1000);
      }
      if (m.result) {
        results.push(m.result);
        if (results.length === cfg.workers) {
          const sum = (k) => results.reduce((a, r) => a + r[k], 0);
          const secs = Math.max(...results.map((r) => r.secs));
          const pct = (k) => {
            const a = results.flatMap((r) => r[k]).sort((x, y) => x - y);
            const p = (q) => a.length ? +a[Math.min(a.length - 1, Math.floor(q * a.length))].toFixed(2) : null;
            return { n: a.length, p50: p(0.5), p95: p(0.95), p99: p(0.99) };
          };
          console.log('RESULT ' + JSON.stringify({
            ops: sum('ops'), deliveries: sum('deliveries'), timeouts: sum('timeouts'), errors: sum('errors'),
            closed: sum('closed'), secs, opsPerSec: sum('ops') / secs, deliveriesPerSec: sum('deliveries') / secs,
            opLatency: pct('lat'), deliveryLatency: pct('dlat'),
          }));
          setTimeout(() => process.exit(0), 3000); // stay alive so the driver can read our cgroup
        }
      }
    });
    w.on('exit', (c) => { if (c) { console.log('WORKER_DIED', c); process.exit(1); } });
  }
} else worker();

function worker() {
  const me = +process.env.W;
  let on = false, t0 = 0, done = false;
  const s = { ops: 0, deliveries: 0, timeouts: 0, errors: 0, closed: 0 };
  let lat = [], dlat = [];
  const rooms = [];
  for (let r = me; r < cfg.rooms; r += cfg.workers) rooms.push(r);

  const complete = (c, start) => {
    if (on) { s.ops++; if (lat.length < 200000) lat.push(now() - start); }
  };

  function nextOp(c) {
    if (done || c.ws.readyState !== 1) return;
    const n = c.n++;
    const k = n % 10;
    c.t = now();
    if (k === 5) { c.wait = 'SYNC'; c.ws.send('{"type":"SYNC_REQUEST"}'); }
    else if (k === 9 && c.m === 0) {
      c.wait = 'SEEK'; c.pos = n + 1; c.ws.send(`{"type":"SEEK","position":${c.pos}}`);
    } else { c.wait = 'CHAT'; c.ws.send(JSON.stringify({ type: 'CHAT_MSG', text: `@${c.t}@ hello everyone` })); }
  }

  function onMsg(c, data) {
    if (on) s.deliveries++;
    if (!cfg.rate && !c.wait) return;            // passive receiver: just count
    const str = data.toString();
    const isChat = str.startsWith('{"type":"CHAT_MSG"');
    if (cfg.rate && isChat && on && dlat.length < 400000) {
      const a = str.indexOf('@'); dlat.push(now() - parseFloat(str.slice(a + 1, str.indexOf('@', a + 1))));
    }
    if (str.startsWith('{"type":"ERROR"')) { if (on) s.errors++; if (!c.logged) { c.logged = 1; console.log('SERVER_ERROR', str); } }
    if (!c.wait) return;
    const hit = (c.wait === 'CHAT' && isChat && str.includes(c.uid))
      || (c.wait === 'SYNC' && str.startsWith('{"type":"SYNC_RESPONSE"'))
      || (c.wait === 'SEEK' && str.startsWith('{"type":"SEEK"') && str.includes(`"position":${c.pos},`));
    if (hit) { c.wait = null; complete(c, c.t); if (!cfg.rate) nextOp(c); }
  }

  function connect(r, m) {
    return new Promise((res, rej) => {
      const N = cfg.targets.length;
      const i = cfg.placement === 'sticky' ? r % N : (r + m) % N;
      const ws = new WebSocket(`${cfg.targets[i]}/ws?roomId=room-${r}&token=tok-${r}`, { perMessageDeflate: false });
      const c = { ws, r, m, uid: `"u-${r}-${m}"`, n: r + m, wait: null, t: 0 };
      let joined = false;
      ws.on('open', () => ws.send(JSON.stringify({ type: 'JOIN', roomId: `room-${r}`, userId: `u-${r}-${m}`, role: m ? 'guest' : 'host', displayName: `u${m}` })));
      ws.on('message', (d) => {
        if (!joined && d.toString().startsWith('{"type":"QUEUE_UPDATE"')) { joined = true; res(c); }
        onMsg(c, d);
      });
      ws.on('close', () => { if (!done) s.closed++; });
      ws.on('error', rej);
    });
  }

  (async () => {
    const clients = [];
    for (const r of rooms) clients.push(...await Promise.all(Array.from({ length: cfg.members }, (_, m) => connect(r, m))));
    process.on('message', (m) => {
      if (m === 'go') {
        const act = clients.filter((c) => c.m < cfg.active);
        if (cfg.rate) {
          const gap = 1000 * cfg.active / cfg.rate;
          act.forEach((c) => setTimeout(() => setInterval(() => nextOp(c), gap), Math.random() * gap));
        } else {
          act.forEach(nextOp);
          setInterval(() => { const t = now(); act.forEach((c) => { if (c.wait && t - c.t > OP_TIMEOUT) { if (on) s.timeouts++; c.wait = null; nextOp(c); } }); }, 1000);
        }
      }
      if (m === 'start') { on = true; t0 = now(); }
      if (m === 'stop') { on = false; done = true; process.send({ result: { ...s, secs: (now() - t0) / 1000, lat, dlat } }); }
    });
    process.send({ ready: 1 });
  })().catch((e) => { console.log('CONNECT_FAIL', e.message); process.exit(1); });
}
