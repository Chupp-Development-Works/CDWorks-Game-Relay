<img src="docs/icon.svg" width="72" height="72" alt="CDWorks Game Relay icon">

# CDWorks Game Relay

Join codes for multiplayer games, hosted on your own server. One player hosts and gets a code like `TRSH-42`, everyone else types it in, and they're playing. Nobody forwards a port or installs a VPN.

It's a small Node.js service with no packages to install, and one relay can serve many games. A peer for Godot 4 is included, and anything else that can open a WebSocket works too.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-dark.svg">
  <img src="docs/how-light.svg" alt="The host and each friend connect outwards to the relay, which sits behind Cloudflare Tunnel or your own proxy">
</picture>

## Contents

- [What it does](#what-it-does)
- [Install on Debian 12](#install-on-debian-12)
- [Put it online](#put-it-online): [Cloudflare Tunnel](#cloudflare-tunnel), [your own proxy](#your-own-proxy)
- [Add a game](#add-a-game)
- [Use it in a Godot game](#use-it-in-a-godot-game)
- [Raccoon Delivery Service](#raccoon-delivery-service)
- [Manage it](#manage-it)
- [How many rooms fit](#how-many-rooms-fit)
- [Install with Docker](#install-with-docker)
- [Troubleshooting](#troubleshooting)
- [Limits](#limits)
- [Protocol for other engines](#protocol-for-other-engines)
- [Work on it](#work-on-it)
- [License](#license)

## What it does

- Hands out short join codes, with no vowels, so they never spell anything
- Passes packets between players without looking inside them
- Lets the host kick players and lock the room
- Keeps games apart: each has its own key, and can't see another's rooms
- Turns away players whose version doesn't match the host's, and tells them why
- Slows down anyone guessing codes, and limits connections, rooms and traffic
- Skips packets marked as unreliable for players whose connection can't keep up
- Starts with the server, and restarts if it stops

## Install on Debian 12

These steps start from a fresh install, on a real machine, a VM or a container. One core and 512 MB of memory are plenty.

1. Log in as root, or run `su -`.
2. Get the code and run the installer. It installs Node.js from Debian if it's missing.

   ```sh
   apt update && apt install -y git
   git clone https://github.com/Chupp-Development-Works/CDWorks-Game-Relay
   cd CDWorks-Game-Relay
   ./install.sh
   ```

3. Register your game, using lowercase letters, digits and dashes. This prints its key.

   ```sh
   game-relay add my-game
   ```

The relay is now running, but only this machine can reach it. Next, [put it online](#put-it-online).

It also installs on Debian 13 and recent Ubuntu.

## Put it online

Players need an `https` address. The relay itself speaks plain HTTP on port 8787, and expects a tunnel or a proxy in front of it.

### Cloudflare Tunnel

There's nothing to forward on your router. You need a domain on Cloudflare.

1. In the Cloudflare dashboard, open **Networking**, then **Tunnels**, and select **Create a tunnel**. If you already have one, skip to step 3.
2. Pick **Debian**, then run the command it shows you on the relay's machine.
3. Select the tunnel, open its **Routes** tab, and choose **Add route**, then **Published application**.
4. Enter a subdomain, such as `relay`, and pick your domain.
5. Set the service URL to `http://localhost:8787` and save.
6. Open `https://relay.example.com/health`, with your own address. It should say `{"ok":true}`.

Don't put Cloudflare Access or a bot challenge on this address. Games can't sign in or click through them.

If the tunnel runs on a different machine, set `BIND=0.0.0.0` in `/etc/default/game-relay`, run `systemctl restart game-relay`, and use the relay's own address in step 5.

### Your own proxy

In `/etc/default/game-relay`, set `TRUST_PROXY=proxy`, then run `systemctl restart game-relay`. For Nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 120s;
}
```

`TRUST_PROXY` tells the relay whose word to take for a player's address. If players can reach port 8787 directly, leave it empty. Otherwise they can make addresses up and get around the limits.

## Add a game

There's no public sign-up. You add the games, and hand out the keys.

| Command | What it does |
| --- | --- |
| `game-relay add my-game` | Adds a game with up to 50 rooms of 8 players, and prints its key |
| `game-relay add my-game 20 4` | The same, with up to 20 rooms of 4 players |
| `game-relay add my-game 20 4 KEY` | The same, with a key you already have |
| `game-relay list` | Shows every game, its key and its limits |
| `game-relay remove my-game` | Stops new rooms for that game. Rooms already open stay open. |

Changes take effect within 15 seconds, without a restart.

A key that ships inside a game is a label, not a secret, because anyone can dig it out of the files. It keeps games apart and lets you switch one off. If a key is abused, remove the game, add it again, and ship the new key.

## Use it in a Godot game

Copy [`godot/relay_peer.gd`](godot/relay_peer.gd) into your project. It's a `MultiplayerPeer`, so RPCs, `MultiplayerSpawner` and `MultiplayerSynchronizer` work the way they do with ENet.

```gdscript
var peer := RelayPeer.new()
peer.opened.connect(func(code: String) -> void: print("Tell your friends: ", code))
peer.refused.connect(func(why: String, _detail: String) -> void: print("Didn't work: ", why))

# To host, with up to 4 players:
peer.host("wss://relay.example.com", KEY, "1.0", 4)
# To join:
peer.join("wss://relay.example.com", KEY, "1.0", "TRSH-42")

multiplayer.multiplayer_peer = peer
```

[`godot/example.gd`](godot/example.gd) is a complete lobby in about 50 lines. Written and tested with Godot 4.4.

- The host is always peer 1, and every player is connected to every other.
- The third argument is your game's version. Host and players must match exactly.
- When the host leaves, the room closes for everyone.

## Raccoon Delivery Service

![Raccoon Delivery Service: the join screen with a code typed in](docs/join.png)

The game connects to the relay at `relay.cdworks.us` by itself, so players have nothing to set up.

To play it through your own relay, add it with `game-relay add raccoon-delivery 50 4`. Then everyone in the crew opens **Settings**, **Online**, turns on **Use your own relay**, and enters its address and key.

## Manage it

| Command | What it does |
| --- | --- |
| `game-relay status` | Shows whether it's running |
| `game-relay logs` | Follows the log. It lists rooms opening and closing, and how much upload each one used, but no players. |
| `game-relay loadtest` | Works out [how many rooms fit](#how-many-rooms-fit) |
| `game-relay update` | Gets the newest version and restarts, which closes any open rooms |
| `systemctl restart game-relay` | Restarts it, for example after changing a setting |

| Where | What's there |
| --- | --- |
| `/etc/default/game-relay` | Settings: port, who can reach it, what's in front of it |
| `/var/lib/game-relay/games.json` | Your games and their keys. This is the only file to back up. |
| `/opt/game-relay` | The program |

To remove the relay, games and all:

```sh
systemctl disable --now game-relay
rm -r /etc/systemd/system/game-relay.service /usr/local/bin/game-relay /etc/default/game-relay /opt/game-relay /var/lib/game-relay
userdel gamerelay
```

## How many rooms fit

The relay passes every packet on to everyone else in the room, so your upload usually runs out before the machine does. The load test checks both. Put your own upload speed in place of 20, in Mbit/s:

```sh
game-relay loadtest --upload 20
```

It starts a second, private relay on the same machine, fills it with pretend players, and adds rooms until packets arrive late. That takes about a minute. The real relay isn't touched, but it shares the machine, so pick a moment when nobody's playing.

The pretend players send 20 packets of 120 bytes a second, with 4 in a room. That's only a guess at what your game does. For a real answer, measure it:

1. Play a busy round through the relay, then let the host leave.
2. Run `game-relay logs`. The line for that room ends with what it used on average, such as `used 0.380 Mbit/s of upload`.
3. Pass that on: `game-relay loadtest --upload 20 --room 0.38`

`game-relay loadtest --help` lists the other options, such as the number of players.

To hold a game to the number you get, remove it and add it again with that many rooms and [the key it already has](#add-a-game).

## Install with Docker

```sh
git clone https://github.com/Chupp-Development-Works/CDWorks-Game-Relay
cd CDWorks-Game-Relay
cp .env.example .env
docker compose up -d --build
docker compose exec relay node games.js add my-game
```

Settings are in `.env`. Set `LISTEN=0.0.0.0` if your tunnel or proxy runs on another machine. For the commands under [Add a game](#add-a-game), write `docker compose exec relay node games.js` in place of `game-relay`. The load test is `docker compose exec relay node loadtest.js`, and the log is `docker compose logs`.

To update, run `git pull`, then `docker compose up -d --build`.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| The installer says it didn't start | Run `game-relay logs`. If it mentions `226/NAMESPACE`, you're in a Proxmox container without nesting: turn on **Nesting** under the container's **Options**, **Features**, then restart it. |
| `/health` works on the server but not from outside | Check that the tunnel shows as healthy, and that its service URL is `http://`, not `https://`. |
| `/health` works in a browser, but the game can't connect | Something is asking for a sign-in or a challenge. Turn off Cloudflare Access and bot protection for this address. |
| "Doesn't know this game", or `bad-key` | The key in the game doesn't match `game-relay list`. |
| "Nobody's hosting under that code" | Codes stop working when the host leaves or the relay restarts. They also only work within one game. |
| `busy` when hosting | The game is at its room limit, or that address already has 6 rooms open. |
| Everyone shares one limit | `TRUST_PROXY` doesn't match what's in front, so all players appear to come from the same address. |

## Limits

- **Per address:** 24 connections, 6 rooms, and 12 wrong codes a minute.
- **Per player:** 512 KB a second, and 64 KB for a single message.
- **Rooms live in memory.** Restarting the relay closes them all.
- **It uses WebSocket, which runs over TCP.** One lost packet holds up the ones behind it. That's fine for co-op, party and turn-based games, but a competitive shooter is better off with UDP.
- **All traffic goes through your connection.** The [load test](#how-many-rooms-fit) shows how many rooms that allows.

The numbers are constants at the top of [`server.js`](server.js).

## Protocol for other engines

Open a WebSocket to `/v1/play`. Text messages are JSON, and binary messages are game packets.

| Send this first | You get back |
| --- | --- |
| `{"op":"host","key","version","max"}` | `{"op":"hosted","id":1,"code","max"}` |
| `{"op":"join","key","version","code"}` | `{"op":"joined","id","code","peers":[...]}` |

After that, the relay can send:

| Message | Meaning |
| --- | --- |
| `{"op":"peer","id"}` | Someone joined |
| `{"op":"left","id"}` | Someone left |
| `{"op":"closed"}` | The host left, and the room is gone |
| `{"op":"error","why"}` | It's hanging up. `why` is `bad-key`, `no-room`, `full`, `version` (with `theirs`), `busy`, `slow-down`, `kicked`, `too-much` or `bad-message`. |

The host can send `{"op":"kick","id"}` and `{"op":"lock","on":true}`.

A packet is an `int32` target, a `uint8` of flags, then your data, little-endian. Target 0 is everyone, `n` is only player n, and `-n` is everyone except n. Bit 0 of the flags means the packet may be dropped, and the other seven are yours. Packets arrive with the sender's id in place of the target.

Over plain HTTP, with the key in an `X-Game-Key` header, `/v1/rooms/TRSH-42` shows a room's players, version and whether it's open, and `/v1/stats` counts your game's rooms and players. `/health` needs no key.

## Work on it

```sh
npm test                          # needs Node 22
GAMES_FILE=dev.json node games.js add test
GAMES_FILE=dev.json npm start
```

## License

The relay is open source under the [GNU Affero General Public License, version 3](LICENSE).

- **You can** run it, change it, fork it and share it, for free.
- **If you change it and other people use your version,** even only over the internet, you have to offer them the source code of that version under the same license.

The files in [`godot/`](godot) are under the [MIT license](godot/LICENSE) instead, so you can put them in any game, including ones you sell, without opening up the game. Keep their license text with them, for example in your credits.

This is a summary. The licenses themselves are what counts. The CDWorks name and icon aren't included, so give your own version a different name. See [NOTICE.md](NOTICE.md).
