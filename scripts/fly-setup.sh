#!/bin/sh
# One-time move of AXON's paper bot to Fly.io, so it keeps trading while the Mac is asleep or offline.
# Run it yourself from the AXON folder:   sh scripts/fly-setup.sh
#
# The parts that need you: signing in to Fly in the browser (and adding a card there if Fly asks) and choosing a
# dashboard password. Your Alpaca paper keys go from .env straight into Fly's encrypted secrets; nothing prints them.
# Safe to re-run: each step checks what is already done.
set -eu
cd "$(dirname "$0")/.."
APP=$(sed -n 's/^app = "\(.*\)"/\1/p' fly.toml)
REGION=$(sed -n 's/^primary_region = "\(.*\)"/\1/p' fly.toml)
FLY="$HOME/.fly/bin/flyctl"
say() { printf '\n\033[1;38;5;208m▲ %s\033[0m\n' "$1"; }

say "1/7  Fly command-line tool"
[ -x "$FLY" ] || curl -fsSL https://fly.io/install.sh | sh -s -- --non-interactive
"$FLY" version

say "2/7  Sign in to Fly (a browser window opens; make the account there if you don't have one)"
"$FLY" auth whoami >/dev/null 2>&1 || "$FLY" auth login
echo "signed in as $("$FLY" auth whoami)"

say "3/7  App $APP and its 1 GB data volume in $REGION"
"$FLY" status -a "$APP" >/dev/null 2>&1 || "$FLY" apps create "$APP" --org personal
"$FLY" volumes list -a "$APP" 2>/dev/null | grep -q axon_data || "$FLY" volumes create axon_data --region "$REGION" --size 1 -a "$APP" --yes

say "4/7  Secrets: Alpaca paper keys from .env, and a dashboard password"
if ! grep -qE '^APCA_API_KEY_ID=.+' .env || ! grep -qE '^APCA_API_SECRET_KEY=.+' .env; then
  echo "Alpaca paper keys are missing from .env; add them first (see .env.example)."; exit 1
fi
grep -E '^APCA_API_(KEY_ID|SECRET_KEY)=' .env | "$FLY" secrets import --stage -a "$APP" >/dev/null
echo "Alpaca paper keys stored as Fly secrets"
if "$FLY" secrets list -a "$APP" 2>/dev/null | grep -q AXON_PASSWORD; then
  echo "dashboard password already set (kept)"
else
  while :; do
    printf 'Choose a dashboard password (12+ characters, typing is hidden): '; stty -echo; read -r PW; stty echo; echo
    printf 'Type it again: '; stty -echo; read -r PW2; stty echo; echo
    [ "$PW" = "$PW2" ] && [ ${#PW} -ge 12 ] && break
    echo "They differ or are shorter than 12 characters. Try again."
  done
  printf 'AXON_PASSWORD=%s\n' "$PW" | "$FLY" secrets import --stage -a "$APP" >/dev/null
  unset PW PW2
  echo "dashboard password stored as a Fly secret"
fi

say "5/7  Stop the Mac copy and pack the trade history (two bots must never trade one Alpaca account)"
PLIST="$HOME/Library/LaunchAgents/com.axon.server.plist"
[ -f "$PLIST" ] && launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
PIDF="$HOME/Library/Logs/AXON/supervisor.pid"
[ -f "$PIDF" ] && kill "$(cat "$PIDF")" 2>/dev/null || true
i=0; while pgrep -f "bun run server/index.ts" >/dev/null && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
pgrep -f "bun run server/index.ts" >/dev/null && { echo "The Mac copy of AXON is still running; quit it and re-run."; exit 1; }
if [ ! -f deploy/seed.db ]; then
  sqlite3 data/axon.db ".backup deploy/seed.db"
  echo "trade history packed ($(du -h deploy/seed.db | cut -f1))"
fi

say "6/7  Deploy (Fly builds the image remotely; a few minutes)"
restart_hint() {
  echo "Deploy did not finish. Nothing else changed. Re-run this script after fixing the error above, or restart"
  echo "the Mac copy meanwhile:  nohup sh scripts/run-forever.sh >> ~/Library/Logs/AXON/server.log 2>&1 &"
}
"$FLY" deploy -a "$APP" --ha=false || { restart_hint; exit 1; }
"$FLY" scale count 1 -a "$APP" --yes >/dev/null   # exactly one bot: a second machine would double-trade
i=0; until curl -fsS "https://$APP.fly.dev/healthz" >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -gt 60 ] && { echo "Not answering yet. Check: $FLY logs -a $APP"; restart_hint; exit 1; }; sleep 5
done
# Cloud is live: keep the Mac copy from ever trading the same account again.
[ -f "$PLIST" ] && mv "$PLIST" "$PLIST.disabled-cloud" && echo "Mac login item turned off ($(basename "$PLIST").disabled-cloud)"
grep -q '^AXON_ALPACA=off' .env || printf '\n# AXON runs on Fly.io now; a Mac copy must not also trade the Alpaca account.\nAXON_ALPACA=off\n' >> .env
rm -f deploy/seed.db   # the volume holds the database now; later images must not carry it

say "7/7  Done. AXON is trading in the cloud."
echo "Dashboard:  https://$APP.fly.dev   (sign in with the password you chose)"
echo "Logs:       $FLY logs -a $APP"
echo "Status:     $FLY status -a $APP"
