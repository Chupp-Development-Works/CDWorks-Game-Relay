// Join codes and a packet relay for small multiplayer games. Players all connect outwards to here over WebSocket,
// so nobody needs a port forward or a VPN. The server never looks inside game packets; one player is the host.
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accept } from './ws.js';
import { Games } from './games.js';

const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ'; // no vowels, no words
const DIGITS = '23456789';
const MAX_MESSAGE = 64 * 1024;
const DROP_ABOVE = 48 * 1024; // a receiver this far behind misses packets marked droppable
const KICK_ABOVE = 1024 * 1024; // and this far behind is a lost cause
const BYTES_PER_SECOND = 512 * 1024;
const BURST = 2 * BYTES_PER_SECOND;
const HELLO_WITHIN = 10_000;
const SILENT_AFTER = 45_000;
const CONNECTIONS_PER_IP = 24;
const ROOMS_PER_IP = 6;
const MISSES_PER_MINUTE = 12;
export const OVERHEAD = 70; // what WebSocket, encryption and the network add to a packet on its way out, roughly

export function startServer({ port = 8787, bind = '0.0.0.0', gamesFile, trustProxy = '', quiet = false } = {}) {
  const games = new Games(gamesFile);
  const rooms = new Map(); // code -> room
  const ips = new Map(); // ip -> {connections, rooms, misses, since}
  const log = quiet ? () => {} : (...a) => console.log(new Date().toISOString(), ...a);

  const ipOf = (req) => {
    if (trustProxy === 'cloudflare' && req.headers['cf-connecting-ip']) return req.headers['cf-connecting-ip'];
    if (trustProxy && req.headers['x-forwarded-for']) return req.headers['x-forwarded-for'].split(',').at(-1).trim();
    return req.socket.remoteAddress || '?';
  };
  const visitor = (ip) => {
    if (!ips.has(ip)) ips.set(ip, { connections: 0, rooms: 0, misses: 0, since: Date.now() });
    return ips.get(ip);
  };
  /** Guessing codes gets slow quickly. */
  const guessing = (v) => {
    if (Date.now() - v.since > 60_000) { v.since = Date.now(); v.misses = 0; }
    return v.misses >= MISSES_PER_MINUTE;
  };
  const tidy = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const pretty = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;
  const newCode = () => {
    for (;;) {
      let c = '';
      for (let i = 0; i < 4; i++) c += LETTERS[randomInt(LETTERS.length)];
      for (let i = 0; i < 2; i++) c += DIGITS[randomInt(DIGITS.length)];
      if (!rooms.has(c)) return c;
    }
  };

  // --- plain HTTP: health, stats, "does this code exist" ---------------------------------------------------------------
  const http = createServer((req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'x-game-key' });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'OPTIONS') return reply(204, {});
    if (req.method !== 'GET') return reply(405, { error: 'method' });
    if (path === '/health') return reply(200, { ok: true });
    const game = games.find(req.headers['x-game-key']);
    if (path.startsWith('/v1/') && !game) return reply(401, { error: 'bad-key' });
    if (path === '/v1/stats') {
      const mine = [...rooms.values()].filter((r) => r.game === game.name);
      return reply(200, { rooms: mine.length, players: mine.reduce((n, r) => n + r.peers.size, 0) });
    }
    const m = path.match(/^\/v1\/rooms\/([A-Za-z0-9-]{1,12})$/);
    if (m) {
      const v = visitor(ipOf(req));
      if (guessing(v)) return reply(429, { error: 'slow-down' });
      const r = rooms.get(tidy(m[1]));
      if (!r || r.game !== game.name) { v.misses++; return reply(404, { error: 'no-room' }); }
      return reply(200, { code: pretty(r.code), players: r.peers.size, max: r.max, version: r.version, open: !r.locked && r.peers.size < r.max });
    }
    reply(404, { error: 'not-found' });
  });
  http.headersTimeout = 10_000;
  http.requestTimeout = 15_000;

  // --- WebSocket: /v1/play ---------------------------------------------------------------------------------------------
  http.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const ip = ipOf(req);
    const v = visitor(ip);
    if (new URL(req.url, 'http://x').pathname !== '/v1/play' || v.connections >= CONNECTIONS_PER_IP) {
      return socket.end(`HTTP/1.1 ${v.connections >= CONNECTIONS_PER_IP ? '429 Too Many Requests' : '404 Not Found'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
    const conn = accept(req, socket, head, MAX_MESSAGE);
    if (!conn) return;
    v.connections++;
    const me = { conn, ip, id: 0, room: null, allowance: BURST, refilled: Date.now() };
    const hello = setTimeout(() => { if (!me.room) conn.close(1008); }, HELLO_WITHIN);
    conn.on('text', (t) => onText(me, t));
    conn.on('binary', (b) => onPacket(me, b));
    conn.on('close', () => {
      clearTimeout(hello);
      v.connections--;
      leave(me);
    });
  });

  const tell = (p, msg) => p.conn.text(JSON.stringify(msg));
  /** Last words, then hang up. Not in the same breath: some clients (Godot) drop what arrives together with the close. */
  const dismiss = (p, msg, status) => {
    if (p.done) return;
    p.done = true;
    tell(p, msg);
    setTimeout(() => p.conn.close(status), 400).unref();
  };
  const refuse = (p, why, more = {}) => { dismiss(p, { op: 'error', why, ...more }, 1008); leave(p); };

  function onText(me, text) {
    if (me.done) return;
    let m;
    try { m = JSON.parse(text); } catch { return refuse(me, 'bad-message'); }
    if (m === null || typeof m !== 'object') return refuse(me, 'bad-message');
    if (!me.room) return enter(me, m);
    if (me.id !== 1) return; // the rest is for hosts
    if (m.op === 'kick') me.room.peers.get(m.id)?.id > 1 && refuse(me.room.peers.get(m.id), 'kicked');
    else if (m.op === 'lock') me.room.locked = Boolean(m.on);
  }

  function enter(me, m) {
    const game = games.find(m.key);
    if (!game) return refuse(me, 'bad-key');
    const v = visitor(me.ip);
    const version = String(m.version ?? '').slice(0, 32);
    if (m.op === 'host') {
      const count = [...rooms.values()].filter((r) => r.game === game.name).length;
      if (count >= game.rooms || v.rooms >= ROOMS_PER_IP) return refuse(me, 'busy');
      const max = Math.max(2, Math.min(game.players, Number(m.max) || game.players));
      const room = { code: newCode(), game: game.name, version, max, locked: false, peers: new Map([[1, me]]), next: 2, ip: me.ip, since: Date.now(), sent: 0 };
      rooms.set(room.code, room);
      v.rooms++;
      me.id = 1;
      me.room = room;
      tell(me, { op: 'hosted', id: 1, code: pretty(room.code), max });
      log('room', pretty(room.code), 'opened for', game.name);
    } else if (m.op === 'join') {
      if (guessing(v)) return refuse(me, 'slow-down');
      const room = rooms.get(tidy(m.code));
      if (!room || room.game !== game.name) { v.misses++; return refuse(me, 'no-room'); }
      if (room.version !== version) return refuse(me, 'version', { theirs: room.version });
      if (room.locked || room.peers.size >= room.max) return refuse(me, 'full');
      me.id = room.next++;
      me.room = room;
      tell(me, { op: 'joined', id: me.id, code: pretty(room.code), peers: [...room.peers.keys()] });
      for (const p of room.peers.values()) tell(p, { op: 'peer', id: me.id });
      room.peers.set(me.id, me);
    } else refuse(me, 'bad-message');
  }

  // In:  int32 target (0 everyone, n only n, -n everyone but n), uint8 flags (bit 0: droppable, the rest is yours), data.
  // Out: int32 sender, the same flags, the same data. Little-endian.
  function onPacket(me, b) {
    if (me.done) return;
    if (!me.room || b.length < 5) return refuse(me, 'bad-message');
    const now = Date.now();
    me.allowance = Math.min(BURST, me.allowance + ((now - me.refilled) / 1000) * BYTES_PER_SECOND) - b.length;
    me.refilled = now;
    if (me.allowance < 0) return refuse(me, 'too-much');
    const target = b.readInt32LE(0);
    const droppable = (b[4] & 1) === 1;
    b.writeInt32LE(me.id, 0);
    const { room } = me; // cutting off a slow host below empties me.room
    for (const [id, p] of room.peers) {
      if (id === me.id || (target > 0 && id !== target) || (target < 0 && id === -target)) continue;
      if (p.conn.backlog > KICK_ABOVE) p.conn.close(1013);
      else if (!droppable || p.conn.backlog < DROP_ABOVE) {
        p.conn.binary(b);
        room.sent += b.length + OVERHEAD;
      }
    }
  }

  function leave(me) {
    const room = me.room;
    if (!room) return;
    me.room = null;
    room.peers.delete(me.id);
    if (me.id === 1) {
      rooms.delete(room.code);
      visitor(room.ip).rooms--;
      const seconds = Math.max(1, (Date.now() - room.since) / 1000);
      log('room', pretty(room.code), `closed after ${Math.round(seconds / 60)} min, used ${((room.sent * 8) / 1e6 / seconds).toFixed(3)} Mbit/s of upload`);
      for (const p of room.peers.values()) { p.room = null; dismiss(p, { op: 'closed' }, 1000); }
    } else for (const p of room.peers.values()) tell(p, { op: 'left', id: me.id });
  }

  const beat = setInterval(() => {
    games.reload();
    for (const room of rooms.values()) {
      for (const p of [...room.peers.values()]) {
        if (Date.now() - p.conn.lastSeen > SILENT_AFTER) p.conn.close(1001);
        else p.conn.ping();
      }
    }
    for (const [ip, v] of ips) if (!v.connections && !v.rooms && Date.now() - v.since > 120_000) ips.delete(ip);
  }, 15_000);

  return new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, bind, () => {
      log(`relay on ${bind}:${http.address().port}, ${Object.keys(games.byName).length} game(s) registered`);
      resolve({
        port: http.address().port, rooms,
        close: () => new Promise((done) => {
          clearInterval(beat);
          for (const r of [...rooms.values()]) for (const p of [...r.peers.values()]) p.conn.close(1001);
          http.closeAllConnections();
          http.close(done);
        }),
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await startServer({
    port: Number(process.env.PORT) || 8787,
    bind: process.env.BIND || '0.0.0.0',
    gamesFile: process.env.GAMES_FILE || join(process.cwd(), 'data', 'games.json'),
    trustProxy: process.env.TRUST_PROXY || '',
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close().then(() => process.exit(0)));
}
