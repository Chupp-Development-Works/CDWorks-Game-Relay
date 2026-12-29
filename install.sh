#!/bin/sh
# Installs CDWorks Game Relay as a service on Debian or Ubuntu. Run as root from this folder. Run it again to update.
set -eu
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin  # plain "su" on Debian leaves out sbin
[ "$(id -u)" = 0 ] || { echo "Run this as root: log in as root, or use su - or sudo."; exit 1; }
cd "$(dirname "$0")"
HERE=$(pwd)

if ! command -v node >/dev/null 2>&1; then
  echo "Installing Node.js..."
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends nodejs >/dev/null
fi
NODE=$(command -v node)
if [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  echo "Needs Node 18 or newer, this machine has $("$NODE" -v)."
  exit 1
fi

id gamerelay >/dev/null 2>&1 || useradd --system --home-dir /var/lib/game-relay --shell /usr/sbin/nologin gamerelay
install -d -o root -g root -m 755 /opt/game-relay
install -m 644 package.json server.js ws.js games.js loadtest.js /opt/game-relay/
install -d -o gamerelay -g gamerelay -m 750 /var/lib/game-relay

if [ ! -f /etc/default/game-relay ]; then
  cat > /etc/default/game-relay <<'CONF'
PORT=8787
# Who can reach it directly. 127.0.0.1: only this machine, for a tunnel or proxy that runs here too. 0.0.0.0: your whole network.
BIND=127.0.0.1
# What's in front: cloudflare, proxy (nginx, Caddy, Traefik...), or empty for nothing. Only set it if players can't go around it.
TRUST_PROXY=cloudflare
CONF
fi

cat > /etc/systemd/system/game-relay.service <<UNIT
[Unit]
Description=CDWorks Game Relay
After=network-online.target
Wants=network-online.target

[Service]
User=gamerelay
WorkingDirectory=/opt/game-relay
Environment=GAMES_FILE=/var/lib/game-relay/games.json
EnvironmentFile=/etc/default/game-relay
ExecStart=$NODE server.js
Restart=always
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/game-relay

[Install]
WantedBy=multi-user.target
UNIT

cat > /usr/local/bin/game-relay <<CMD
#!/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[ "\$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
case "\${1:-}" in
  add|list|remove) cd /opt/game-relay && exec runuser -u gamerelay -- env GAMES_FILE=/var/lib/game-relay/games.json $NODE games.js "\$@" ;;
  status) exec systemctl --no-pager status game-relay ;;
  logs) exec journalctl -u game-relay -n 100 -f ;;
  loadtest) shift; cd /opt/game-relay && exec runuser -u gamerelay -- $NODE loadtest.js "\$@" ;;
  update) git -C "$HERE" pull --ff-only && exec "$HERE/install.sh" ;;
  *) echo "usage: game-relay add <name> [rooms] [players] [key] | list | remove <name> | status | logs | loadtest | update"; exit 1 ;;
esac
CMD
chmod 755 /usr/local/bin/game-relay

systemctl daemon-reload
systemctl enable -q game-relay
systemctl restart game-relay

. /etc/default/game-relay
for i in 1 2 3 4 5 6 7 8 9 10; do
  if "$NODE" -e "fetch('http://127.0.0.1:$PORT/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null; then
    echo
    echo "Game relay is running on port $PORT, and starts with this machine."
    echo "Next:      game-relay add my-game      registers a game and prints its key"
    echo "Settings:  /etc/default/game-relay     then: systemctl restart game-relay"
    exit 0
  fi
  sleep 1
done
echo "It didn't start. Look at: game-relay logs"
exit 1
