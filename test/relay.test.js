import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server.js';

let server, url;
const file = join(mkdtempSync(join(tmpdir(), 'relay-')), 'games.json');
before(async () => {
  writeFileSync(file, JSON.stringify({ rds: { key: 'KEY-A', rooms: 3, players: 4 }, other: { key: 'KEY-B' } }));
  server = await startServer({ port: 0, bind: '127.0.0.1', gamesFile: file, trustProxy: 'x', quiet: true });
  url = `127.0.0.1:${server.port}`;
});
after(() => server.close());

/** A client with a queue you can await, using Node's own WebSocket so our server is checked against somebody else's code. */
async function client(hello, ip = '10.0.0.1') {
  const ws = new WebSocket(`ws://${url}/v1/play`, { headers: { 'x-forwarded-for': ip } });
  ws.binaryType = 'arraybuffer';
  const got = [], waiting = [];
  const push = (m) => (waiting.length ? waiting.shift()(m) : got.push(m));
  ws.onmessage = (e) => push(typeof e.data === 'string' ? JSON.parse(e.data) : Buffer.from(e.data));
  ws.onclose = () => push('closed');
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  if (hello) ws.send(JSON.stringify(hello));
  return {
    ws, next: () => (got.length ? Promise.resolve(got.shift()) : new Promise((r) => waiting.push(r))),
    packet: (to, flags, text) => { const b = Buffer.alloc(5 + Buffer.byteLength(text)); b.writeInt32LE(to, 0); b[4] = flags; b.write(text, 5); ws.send(b); },
  };
}
const host = (ip, extra = {}) => client({ op: 'host', key: 'KEY-A', version: '1', max: 4, ...extra }, ip);
const joinRoom = (code, ip, extra = {}) => client({ op: 'join', key: 'KEY-A', version: '1', code, ...extra }, ip);
const seen = (b) => [b.readInt32LE(0), b[4], b.subarray(5).toString()];

test('host, join, talk, leave', async () => {
  const h = await host('1.1.1.1');
  const hosted = await h.next();
  assert.equal(hosted.op, 'hosted');
  assert.match(hosted.code, /^[B-Z]{4}-[2-9]{2}$/);
  const a = await joinRoom(hosted.code.toLowerCase().replace('-', ' '), '1.1.1.2'); // however people type it
  assert.deepEqual(await a.next(), { op: 'joined', id: 2, code: hosted.code, peers: [1] });
  assert.deepEqual(await h.next(), { op: 'peer', id: 2 });
  const b = await joinRoom(hosted.code, '1.1.1.3');
  assert.deepEqual((await b.next()).peers, [1, 2]);
  await h.next(); await a.next();
  h.packet(0, 6, 'to all');
  assert.deepEqual(seen(await a.next()), [1, 6, 'to all']);
  assert.deepEqual(seen(await b.next()), [1, 6, 'to all']);
  a.packet(3, 1, 'just b');
  assert.deepEqual(seen(await b.next()), [2, 1, 'just b']);
  a.packet(-3, 0, 'not b');
  assert.deepEqual(seen(await h.next()), [2, 0, 'not b']);
  b.ws.close();
  assert.deepEqual(await h.next(), { op: 'left', id: 3 });
  assert.deepEqual(await a.next(), { op: 'left', id: 3 });
  h.ws.close();
  assert.deepEqual(await a.next(), { op: 'closed' });
  assert.equal(await a.next(), 'closed');
});

test('big packets survive, oversized ones cut the connection', async () => {
  const h = await host('2.1.1.1');
  const { code } = await h.next();
  const a = await joinRoom(code, '2.1.1.2');
  await a.next(); await h.next();
  const big = 'x'.repeat(60000);
  h.packet(0, 0, big);
  assert.equal(seen(await a.next())[2], big);
  a.packet(0, 0, 'x'.repeat(70000));
  assert.equal(await a.next(), 'closed');
  assert.deepEqual(await h.next(), { op: 'left', id: 2 });
  h.ws.close();
});

test('refusals', async () => {
  const h = await host('3.1.1.1', { max: 2 });
  const { code } = await h.next();
  const why = async (p) => { const c = await p; const m = await c.next(); assert.equal(await c.next(), 'closed'); return m; };
  assert.equal((await why(client({ op: 'host', key: 'nope' }, '3.1.1.2'))).why, 'bad-key');
  assert.equal((await why(joinRoom('ZZZZ-99', '3.1.1.2'))).why, 'no-room');
  assert.equal((await why(joinRoom(code, '3.1.1.2', { key: 'KEY-B' }))).why, 'no-room'); // another game's key sees nothing
  assert.deepEqual(await why(joinRoom(code, '3.1.1.2', { version: '2' })), { op: 'error', why: 'version', theirs: '1' });
  const a = await joinRoom(code, '3.1.1.3');
  await a.next();
  assert.equal((await why(joinRoom(code, '3.1.1.4'))).why, 'full');
  h.ws.send(JSON.stringify({ op: 'kick', id: 2 }));
  assert.equal((await a.next()).why, 'kicked');
  h.ws.close();
});

test('guessing codes gets you locked out, others are unaffected', async () => {
  for (let i = 0; i < 12; i++) await (await joinRoom('QQQQ-22', '4.1.1.1')).next();
  assert.equal((await (await joinRoom('QQQQ-22', '4.1.1.1')).next()).why, 'slow-down');
  assert.equal((await (await joinRoom('QQQQ-22', '4.1.1.2')).next()).why, 'no-room');
});

test('room limit per game', async () => {
  const all = [];
  for (let i = 0; i < 3; i++) { const h = await host(`5.1.1.${i}`); assert.equal((await h.next()).op, 'hosted'); all.push(h); }
  assert.equal((await (await host('5.1.1.9')).next()).why, 'busy');
  for (const h of all) h.ws.close();
});

test('flooding is cut off', async () => {
  const h = await host('6.1.1.1');
  await h.next();
  for (let i = 0; i < 40; i++) h.packet(0, 0, 'y'.repeat(50000));
  assert.equal((await h.next()).why, 'too-much');
});

test('a host too far behind is cut off, and the relay carries on', async () => {
  const h = await host('9.1.1.1');
  const { code } = await h.next();
  const a = await joinRoom(code, '9.1.1.2');
  await a.next();
  const b = await joinRoom(code, '9.1.1.3');
  await b.next(); await a.next();
  Object.defineProperty(server.rooms.get(code.replace('-', '')).peers.get(1).conn, 'backlog', { value: 2 ** 21 });
  a.packet(0, 0, 'hello');
  assert.deepEqual(await a.next(), { op: 'closed' });
  assert.deepEqual(await b.next(), { op: 'closed' });
  assert.deepEqual(await (await fetch(`http://${url}/health`)).json(), { ok: true });
});

test('http', async () => {
  const get = (p, key) => fetch(`http://${url}${p}`, { headers: { ...(key ? { 'x-game-key': key } : {}), 'x-forwarded-for': '7.1.1.1' } });
  assert.deepEqual(await (await get('/health')).json(), { ok: true });
  assert.equal((await get('/v1/stats')).status, 401);
  const h = await host('7.1.1.2');
  const { code } = await h.next();
  assert.deepEqual(await (await get('/v1/stats', 'KEY-A')).json(), { rooms: 1, players: 1 });
  assert.deepEqual(await (await get(`/v1/rooms/${code}`, 'KEY-A')).json(), { code, players: 1, max: 4, version: '1', open: true });
  assert.equal((await get(`/v1/rooms/${code}`, 'KEY-B')).status, 404);
  h.ws.close();
});

test('garbage on the wire never takes the server down', async () => {
  const hello = 'GET /v1/play HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Forwarded-For: 8.1.1.1\r\n\r\n';
  for (let i = 0; i < 300; i++) {
    await new Promise((done) => {
      const s = net.connect(server.port, '127.0.0.1', () => {
        s.write(i % 5 ? hello : 'GET /v1/play HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        const junk = Buffer.from(Array.from({ length: 1 + ((i * 37) % 400) }, (_, k) => (k * 31 + i * 17 + Math.floor(Math.random() * 256)) & 255));
        s.write(junk);
        setTimeout(() => { s.destroy(); done(); }, 2);
      });
      s.on('error', () => {});
      s.on('data', () => {});
    });
  }
  // fragments, a ping in the middle, one byte at a time
  const mask = (op, fin, text) => { const d = Buffer.from(text); return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | d.length, 0, 0, 0, 0]), d]); };
  const msg = JSON.stringify({ op: 'host', key: 'KEY-A', version: '1' });
  const reply = await new Promise((done) => {
    const s = net.connect(server.port, '127.0.0.1', async () => {
      s.setNoDelay(true);
      s.write(hello.replace('8.1.1.1', '8.1.1.2'));
      for (const byte of Buffer.concat([mask(1, false, msg.slice(0, 20)), mask(9, true, 'hi'), mask(0, true, msg.slice(20))])) s.write(Buffer.from([byte]));
    });
    let all = '';
    s.on('data', (d) => { all += d.toString('latin1'); if (all.includes('hosted')) { s.destroy(); done(all); } });
  });
  assert.ok(reply.includes('\x8a\x02hi'), 'pong came back');
  assert.deepEqual(await (await fetch(`http://${url}/health`)).json(), { ok: true });
});

test('nothing leaks: every room closed when its host went', async () => {
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(server.rooms.size, 0);
});
