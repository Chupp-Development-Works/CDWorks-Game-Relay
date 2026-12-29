// How many rooms fit? This starts a relay of its own on a spare port, fills it with pretend players who talk the way a
// game does, and adds rooms until packets arrive late. The relay that's already running, and its games, aren't touched.
//   node loadtest.js [--upload 20] [--room 0.4] [--players 4] [--rate 20] [--size 120] [--max 1000] [--seconds 3]
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { availableParallelism, cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OVERHEAD, startServer } from './server.js';

const KEY = 'load-test';
const STEPS = [5, 10, 20, 35, 50, 75, 100, 150, 200, 300, 400, 600, 800, 1000, 1500, 2000, 3000, 4000];
const LATE = 50; // ms. On top of the trip over the internet, this is where people start to notice.
const BUSY = 0.85; // of a core. The relay is one process, and above this a small peak makes it fall behind.
const SPARE = 0.8; // how much of the upload to plan with
const TENTHS = 10_000; // delays are counted in tenths of a millisecond, up to a second

const self = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the private relay ---------------------------------------------------------------------------------------------------
async function relay() {
  const dir = mkdtempSync(join(tmpdir(), 'load-test-'));
  const gamesFile = join(dir, 'games.json');
  writeFileSync(gamesFile, JSON.stringify({ test: { key: KEY, rooms: 1e6, players: 64 } }));
  const server = await startServer({ port: 0, bind: '127.0.0.1', gamesFile, trustProxy: 'proxy', quiet: true });
  rmSync(dir, { recursive: true });
  let cpu, at;
  process.on('message', (m) => {
    if (m === 'start') { cpu = process.cpuUsage(); at = performance.now(); return; }
    const { user, system } = process.cpuUsage(cpu);
    process.send({ cpu: (user + system) / 1000 / (performance.now() - at) });
  });
  process.send({ port: server.port });
}

// --- the pretend players -------------------------------------------------------------------------------------------------
/** A WebSocket client with only what this needs. Node 18 doesn't have one of its own. */
function connect(port, ip, hello, on) {
  const socket = net.connect(port, '127.0.0.1');
  socket.setNoDelay(true);
  socket.on('error', () => {});
  socket.on('close', on.close);
  // Masked, as clients have to, with a mask of zeros. The relay does the same work for any mask.
  const frame = (op, n) => {
    const at = n < 126 ? 6 : 8;
    const b = Buffer.alloc(at + n);
    b[0] = 0x80 | op;
    if (n < 126) b[1] = 0x80 | n;
    else { b[1] = 0x80 | 126; b.writeUInt16BE(n, 2); }
    return [b, at];
  };
  socket.write(`GET /v1/play HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Forwarded-For: ${ip}\r\n\r\n`);
  const text = Buffer.from(JSON.stringify(hello));
  const [first, start] = frame(1, text.length);
  text.copy(first, start);
  socket.write(first);

  let buf = Buffer.alloc(0), greeted = false;
  socket.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    if (!greeted) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      greeted = true;
      buf = buf.subarray(end + 4);
    }
    while (buf.length >= 2) {
      const short = buf[1] < 126;
      const at = short ? 2 : 4;
      if (buf.length < at) return;
      const n = short ? buf[1] : buf.readUInt16BE(2);
      if (buf.length < at + n) return;
      const data = buf.subarray(at, at + n);
      if (buf[0] === 0x82) on.packet(data);
      else if (buf[0] === 0x81) on.text(JSON.parse(data));
      buf = buf.subarray(at + n);
    }
  });
  /** To everyone in the room, droppable like positions are, with the time in it. */
  return (size, now) => {
    const [b, at] = frame(2, 5 + size);
    b[at + 4] = 1;
    b.writeDoubleLE(now, at + 5);
    socket.write(b);
  };
}

function players() {
  const all = []; // {send, next}
  let config, sent = 0, got = 0, lost = 0, count = 0, cpu, at;
  const delays = new Uint32Array(TENTHS);
  const packet = (b) => { got++; delays[Math.min(TENTHS - 1, Math.max(0, Math.round((performance.now() - b.readDoubleLE(5)) * 10)))]++; };
  const enter = (hello) => new Promise((ok, no) => {
    const ip = `10.${config.maker}.${count >> 8}.${count++ & 255}`; // everyone from their own address, or the limits kick in
    const send = connect(config.port, ip, { key: KEY, version: '1', ...hello }, {
      packet,
      text: (m) => { if (m.op === 'hosted' || m.op === 'joined') ok({ send, code: m.code }); else if (m.op === 'error') no(new Error(m.why)); },
      close: () => { lost++; no(new Error('the relay hung up')); },
    });
  });
  const room = async () => {
    const host = await enter({ op: 'host', max: config.players });
    const others = await Promise.all(Array.from({ length: config.players - 1 }, () => enter({ op: 'join', code: host.code })));
    for (const { send } of [host, ...others]) all.push({ send, next: performance.now() + Math.random() * config.gap });
  };
  process.on('message', async (m) => {
    if (m.port) {
      config = m;
      setInterval(() => {
        const now = performance.now();
        for (const p of all) {
          if (p.next > now) continue;
          p.send(config.size, now);
          sent++;
          p.next = Math.max(p.next + config.gap, now - config.gap); // catches up a little, but never in one big burst
        }
      }, 4);
    } else if (m.add !== undefined) {
      try {
        for (let left = m.add; left > 0; left -= 10) await Promise.all(Array.from({ length: Math.min(10, left) }, room));
        process.send({ ready: true });
      } catch (e) { process.send({ failed: e.message }); }
    } else if (m.start) {
      sent = got = lost = 0;
      delays.fill(0);
      cpu = process.cpuUsage();
      at = performance.now();
    } else {
      const { user, system } = process.cpuUsage(cpu);
      const ms = performance.now() - at;
      process.send({ sent, got, lost, due: (all.length * ms) / config.gap, cpu: (user + system) / 1000 / ms, delays: Array.from(delays) });
    }
  });
}

// --- the test itself -----------------------------------------------------------------------------------------------------
function options(args) {
  const o = { upload: 0, room: 0, players: 4, rate: 20, size: 120, max: 1000, seconds: 3 };
  const limits = { upload: [0.1, 1e5], room: [0.001, 1000], players: [2, 64], rate: [1, 120], size: [8, 60000], max: [5, 4000], seconds: [1, 60] };
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i].replace(/^--/, '');
    const value = Number(args[i + 1]);
    if (!args[i].startsWith('--') || !Object.hasOwn(o, name)) return null;
    const [low, high] = limits[name];
    if (!(value >= low && value <= high)) { console.error(`--${name} has to be a number from ${low} to ${high}.`); process.exit(1); }
    o[name] = value;
  }
  if (o.rate * (o.size + 5) > 500_000) { console.error('That is more than the 512 KB a second that the relay allows one player.'); process.exit(1); }
  return o;
}

const number = (n) => Math.round(n).toLocaleString('en-US');
const mbit = (n) => (n < 1 ? n.toFixed(2) : n.toFixed(1));

async function main() {
  const o = options(process.argv.slice(2));
  if (!o) {
    console.log(`usage: loadtest [--upload 20] [--room 0.4] [--players 4] [--rate 20] [--size 120] [--max 1000] [--seconds 3]

  --upload    your upload speed in Mbit/s, to see how many rooms it can carry
  --room      what one room really uses in Mbit/s, from the relay's log. Otherwise it's worked out from the next three.
  --players   players in a room
  --rate      packets each player sends a second
  --size      bytes in a packet
  --max       stop at this many rooms
  --seconds   how long to measure each step`);
    process.exit(1);
  }
  const cores = availableParallelism?.() ?? cpus().length;
  const children = [];
  const child = (role) => {
    const c = fork(self, [role]);
    children.push(c);
    c.ask = (m) => new Promise((r) => { c.once('message', r); if (m) c.send(m); });
    c.once('exit', () => { if (!done) { console.error('\nA part of the test stopped, most likely because the machine ran out of memory. Try a lower --max.'); stop(1); } });
    return c;
  };
  let done = false;
  const stop = (code) => { done = true; for (const c of children) c.kill(); process.exit(code); };
  process.once('SIGINT', () => stop(130));

  const server = child('relay');
  const { port } = await server.ask();
  // The relay needs a core to itself. What's left makes the players.
  const makers = Array.from({ length: Math.max(1, Math.min(4, cores - 1)) }, () => child('players'));
  makers.forEach((c, maker) => c.send({ port, maker, players: o.players, size: o.size, gap: 1000 / o.rate }));

  console.log(`A private relay on this machine, with ${o.players} players in a room. Each sends ${o.rate} packets of ${o.size} bytes a second.\n`);
  console.log('  Rooms  Players  Packets out/s  Relay CPU  Slowest 1%');
  let rooms = 0, good = 0, why = '';
  for (const step of [...STEPS.filter((n) => n < o.max), o.max]) {
    const adding = await Promise.all(makers.map((c, i) => c.ask({ add: Math.floor((step + i) / makers.length) - Math.floor((rooms + i) / makers.length) })));
    const failed = adding.find((a) => a.failed);
    if (failed) { why = `it couldn't open more rooms (${failed.failed})`; break; }
    rooms = step;
    await sleep(1000);
    server.send('start');
    for (const c of makers) c.send({ start: true });
    await sleep(o.seconds * 1000);
    const [{ cpu }, ...made] = await Promise.all([server.ask('stop'), ...makers.map((c) => c.ask({ stop: true }))]);
    const sum = (key) => made.reduce((n, m) => n + m[key], 0);
    const arrived = sum('got') / (sum('sent') * (o.players - 1));
    let left = sum('got') * 0.01, tenths = TENTHS - 1;
    for (; tenths > 0; tenths--) { left -= made.reduce((n, m) => n + m.delays[tenths], 0); if (left <= 0) break; }
    const delay = tenths / 10;

    // The players share this machine. When they are what falls behind, that says nothing about the relay.
    const starved = made.some((m) => m.cpu > 0.9) || (cpu + sum('cpu')) / cores > BUSY;
    if (cpu > BUSY) why = 'the relay needs more than one core can do';
    else if (sum('sent') < sum('due') * 0.95) why = 'players';
    else if (sum('lost') || arrived < 0.99 || delay > LATE) why = starved ? 'players' : sum('lost') ? 'players were cut off' : arrived < 0.99 ? 'packets went missing' : 'packets arrive late';
    console.log(`${number(rooms).padStart(7)}${number(rooms * o.players).padStart(9)}${number(sum('got') / o.seconds).padStart(15)}${`${Math.round(cpu * 100)}%`.padStart(11)}${`${delay.toFixed(1)} ms`.padStart(12)}${why ? '  too much' : ''}`);
    if (why) break;
    good = rooms;
  }

  const least = !why || why === 'players';
  console.log(`\nThis machine: ${least ? 'at least' : 'about'} ${number(good)} rooms, or ${number(good * o.players)} players.${
    why === 'players' ? ' After that, making the pretend players took more than this machine has, so the real limit is higher.'
      : why ? ` After that, ${why}.` : ' The test stops there. Use --max to go on.'}`);
  const each = o.room || (o.players * (o.players - 1) * o.rate * (o.size + 5 + OVERHEAD) * 8) / 1e6;
  console.log(`One room: ${o.room ? '' : 'about '}${mbit(each)} Mbit/s of upload${o.room ? '' : ', if your game sends what this test does'}.`);
  if (o.upload) {
    const fit = Math.floor((o.upload * SPARE) / each);
    console.log(`Your upload: ${number(fit)} rooms in ${o.upload} Mbit/s, with a fifth kept free for everything else.`);
    console.log(fit <= good ? `\nPlan for ${number(fit)} rooms. Your upload is the limit.`
      : least ? `\nPlan for ${number(good)} rooms. Your upload could take more, and this machine might too.` : `\nPlan for ${number(good)} rooms. This machine is the limit.`);
  } else console.log('To see how many rooms your connection can carry, add --upload and its speed in Mbit/s, such as --upload 20.');
  stop(0);
}

if (process.argv[1] === self) {
  const role = process.send && process.argv[2];
  if (role) {
    process.on('disconnect', () => process.exit());
    try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch {} // if memory runs out, this has to go, not the real relay
  }
  await (role === 'relay' ? relay() : role === 'players' ? players() : main());
}
