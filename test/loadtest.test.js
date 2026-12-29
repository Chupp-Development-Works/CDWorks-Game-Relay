import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const run = (...args) => new Promise((done) => {
  execFile(process.execPath, [fileURLToPath(new URL('../loadtest.js', import.meta.url)), ...args], (e, out, err) => done({ code: e?.code ?? 0, out, err }));
});

test('load test: fills a relay of its own and works out how many rooms fit', async () => {
  const { code, out, err } = await run('--players', '3', '--rate', '10', '--size', '100', '--max', '10', '--seconds', '1', '--upload', '1');
  assert.equal(code, 0, err);
  const steps = [...out.matchAll(/^ +(\d+) +(\d+) +([\d,]+) +\d+% +[\d.]+ ms$/gm)].map((m) => m.slice(1, 3).map(Number));
  assert.deepEqual(steps, [[5, 15], [10, 30]]);
  assert.match(out, /This machine: at least 10 rooms, or 30 players\./);
  // 3 players, each to 2 others, 10 times a second: 60 packets of 100 + 5 + 70 bytes are 0.084 Mbit/s. 0.8 / 0.084 = 9.5
  assert.match(out, /One room: about 0\.08 Mbit\/s/);
  assert.match(out, /Plan for 9 rooms\. Your upload is the limit\./);
});

test('load test: a measured room counts instead, and nonsense is refused', async () => {
  assert.match((await run('--players', '2', '--max', '5', '--seconds', '1', '--upload', '10', '--room', '4')).out, /Plan for 2 rooms\./);
  assert.equal((await run('--players', 'many')).code, 1);
  assert.match((await run('--help')).out, /^usage: loadtest/);
});
