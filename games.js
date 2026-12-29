// The list of games allowed to use this relay, one key each. Also the command line for managing it:
//   node games.js add my-game [rooms] [players] [key]     node games.js list     node games.js remove my-game
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export class Games {
  constructor(file) {
    this.file = file;
    this.stamp = 0;
    this.byName = {};
    this.reload();
  }

  /** Picks up edits without a restart; a broken file keeps the previous list. */
  reload() {
    if (!existsSync(this.file)) return;
    const stamp = statSync(this.file).mtimeMs;
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    try {
      this.byName = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (e) {
      console.error(`${this.file} is not valid JSON, keeping the old list: ${e.message}`);
    }
  }

  /** -> {name, rooms, players} or null */
  find(key) {
    const given = Buffer.from(String(key || ''));
    for (const [name, g] of Object.entries(this.byName)) {
      const want = Buffer.from(g.key);
      if (given.length === want.length && timingSafeEqual(given, want)) return { name, rooms: g.rooms ?? 50, players: g.players ?? 8 };
    }
    return null;
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + '.tmp', JSON.stringify(this.byName, null, 2) + '\n', { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const games = new Games(process.env.GAMES_FILE || join(process.cwd(), 'data', 'games.json'));
  const [cmd, name, rooms, players, given] = process.argv.slice(2);
  if (cmd === 'add' && /^[a-z0-9-]{1,40}$/.test(name || '')) {
    if (games.byName[name]) {
      console.error(`${name} already exists. Remove it first to get a new key.`);
      process.exit(1);
    }
    if (given !== undefined && !/^[\w-]{16,64}$/.test(given)) {
      console.error('A key of your own has to be 16 to 64 letters, digits, - or _.');
      process.exit(1);
    }
    games.byName[name] = { key: given || randomBytes(18).toString('base64url'), rooms: Number(rooms) || 50, players: Number(players) || 8 };
    games.save();
    console.log(`${name}: ${games.byName[name].key}`);
  } else if (cmd === 'remove' && games.byName[name]) {
    delete games.byName[name];
    games.save();
    console.log(`removed ${name}`);
  } else if (cmd === 'list') {
    for (const [n, g] of Object.entries(games.byName)) console.log(`${n}\t${g.key}\trooms ${g.rooms ?? 50}\tplayers ${g.players ?? 8}`);
  } else {
    console.error('usage: add <name> [rooms] [players] [key] | list | remove <name>   (names: a-z, 0-9, -)');
    process.exit(1);
  }
}
