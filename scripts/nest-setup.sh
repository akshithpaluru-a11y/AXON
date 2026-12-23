#!/bin/sh
# Put AXON's public read-only demo on Nest, Hack Club's free Linux hosting (https://hackclub.app), or bring it up to date.
# Run it from your Mac, in this folder:
#   ssh <username>@hackclub.app 'sh -s -- <username>.hackclub.app' < scripts/nest-setup.sh
# Then open the Nest dashboard > Domains and add <username>.hackclub.app with target port 7860. Run it again after a
# push to update the demo. It needs the Ubuntu or Debian container.
#
# It builds the last commit on GitHub, so nothing local is copied: no .env, no keys, no data/. The settings match
# deploy/demo.Dockerfile: AXON_DEMO=1 refuses every change and places no trades, not even on paper.
set -eu
# The braces make the shell read the whole script before it starts, and /dev/null keeps apt or bun from eating the rest
# of it when it arrives over ssh.
{
domain="${1:?usage: sh nest-setup.sh <username>.hackclub.app}"
case "$domain" in *://*|*/*|*[!A-Za-z0-9.-]*) echo "Give the bare domain, like you.hackclub.app" >&2; exit 1 ;; esac
[ "$(uname -s)" = Linux ] || { echo "This runs on the Nest container, not on your Mac. The ssh command is at the top of this file." >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "Run this as root (on Nest you are root by default)." >&2; exit 1; }
port=7860
app=/opt/axon
data=/var/lib/axon

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git unzip >/dev/null
if ! [ -x /usr/local/bin/bun ]; then
  curl -fsSL https://bun.sh/install -o /tmp/bun-install.sh
  BUN_INSTALL=/usr/local bash /tmp/bun-install.sh bun-v1.3.14
  rm -f /tmp/bun-install.sh
fi

if [ -d "$app/.git" ]; then
  git -C "$app" fetch -q --depth 1 origin master
  git -C "$app" reset -q --hard origin/master
else
  git clone -q --depth 1 https://github.com/akshithpaluru-a11y/AXON.git "$app"
fi
cd "$app"
/usr/local/bin/bun install --frozen-lockfile
/usr/local/bin/bun run build

id axon >/dev/null 2>&1 || useradd --system --home-dir "$data" --shell /usr/sbin/nologin axon
install -d -o axon -g axon "$data"

cat > /etc/systemd/system/axon-demo.service <<UNIT
[Unit]
Description=AXON public read-only demo
Wants=network-online.target
After=network-online.target

[Service]
User=axon
WorkingDirectory=$app
ExecStart=/usr/local/bin/bun run server/index.ts
Environment=AXON_DEMO=1 AXON_ALPACA=off AXON_DEEP_REFRESH=off AXON_RESEARCH_DUTY=0.05 AXON_KRAKEN_BOOKS=0
Environment=AXON_SERVE_WEB=1 AXON_HOST=0.0.0.0 AXON_PORT=$port AXON_DB=$data/axon.db
Environment=AXON_OPTIONS_TEST=$app/deploy/options-test.json AXON_PUBLIC_ORIGIN=https://$domain
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q axon-demo
systemctl restart axon-demo

# Ask for the page itself: /healthz says ok even when the web build is missing.
i=0
until curl -fs -m 5 -o /dev/null "http://127.0.0.1:$port/"; do
  i=$((i + 1))
  if [ "$i" -ge 30 ]; then echo "AXON did not come up. Its log:" >&2; journalctl -u axon-demo -n 30 --no-pager >&2; exit 1; fi
  sleep 2
done
echo
echo "AXON's demo is running on port $port, from GitHub commit $(git rev-parse --short HEAD)."
echo "Now add $domain with target port $port in the Nest dashboard (Domains), then open https://$domain"
} </dev/null
