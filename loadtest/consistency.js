/**
 * Does the app behave the same when a room spans two instances? Run by consistency.sh against app0/app1.
 * Every check runs twice: both clients on ONE instance (control), then split across TWO.
 */
'use strict';
const WebSocket = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const H = (i) => `ws://wplt-app${i}:3000`;
async function join(host, room, user, role) {
  const ws = new WebSocket(`${host}/ws?roomId=room-${room}&token=tok-${room}`);
  const c = { ws, log: [], send: (o) => ws.send(JSON.stringify(o)), last: (t) => [...c.log].reverse().find((m) => m.type === t) };
  ws.on('message', (d) => c.log.push(JSON.parse(d)));
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  c.send({ type: 'JOIN', roomId: `room-${room}`, userId: user, role, displayName: user });
  await sleep(400);
  return c;
}
let room = 0;
async function scenario(label, a, b) {
  const r = room++;
  const host = await join(a, r, 'host', 'host'), guest = await join(b, r, 'guest', 'guest');
  host.send({ type: 'LOAD', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }); await sleep(300);
  guest.send({ type: 'SYNC_REQUEST' }); await sleep(300);              // guest's instance reads (and caches) state
  host.send({ type: 'PLAY', position: 5 }); await sleep(200);
  host.send({ type: 'SEEK', position: 600 }); await sleep(300);
  const seek = guest.last('SEEK');
  guest.send({ type: 'SYNC_REQUEST' }); await sleep(300);
  const sync = guest.last('SYNC_RESPONSE');
  const late = await join(b, r, 'late', 'guest');
  const cu = late.last('CATCHUP');
  guest.send({ type: 'CHAT_MSG', text: 'hi' }); await sleep(300);
  guest.send({ type: 'SYNC_CHECK', position: 1, expected: 1, drift: 0, status: 'playing' }); await sleep(300);
  console.log(`\n[${label}]  host sought to 600 s, playing`);
  console.log(`  broadcast SEEK reached guest : ${seek ? seek.position : 'NO'}`);
  console.log(`  chat reached host            : ${!!host.last('CHAT_MSG')}`);
  console.log(`  guest "Sync now" answer      : ${sync && sync.position.toFixed(1)} s, ${sync && sync.status}`);
  console.log(`  late joiner CATCHUP          : ${cu ? `${cu.effectivePosition.toFixed(1)} s, ${cu.status}` : 'none'}`);
  console.log(`  SYNC_CHECK                   : ${guest.last('ERROR')?.message ?? 'ok'}`);
  // host leaves: is the oldest guest (on another instance from the late joiner) promoted and told?
  host.ws.close(); await sleep(3200);
  const ml = guest.last('MEMBER_LIST');
  console.log(`  host left -> new host        : ${ml?.members.find((m) => m.role === 'host')?.userId ?? 'NONE'}; HOST_PROMOTED delivered: ${!!guest.last('HOST_PROMOTED')}`);
  guest.ws.close(); late.ws.close();
}
(async () => {
  await scenario('same instance', H(0), H(0));
  await scenario('two instances', H(0), H(1));
  process.exit(0);
})();
