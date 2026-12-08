#!/bin/sh
# Keep the AXON paper-trading server running: restart it if it ever exits, and hold a caffeinate assertion so the
# Mac does not idle-sleep while it runs. Paper money only; live trading does not exist in this build.
#
#   start:  nohup sh scripts/run-forever.sh >> ~/Library/Logs/AXON/server.log 2>&1 &
#   stop:   kill "$(cat ~/Library/Logs/AXON/supervisor.pid)"
#
# Closing the laptop lid still sleeps a Mac unless sleep is disabled (sudo pmset -a disablesleep 1; undo with 0)
# or it runs in clamshell mode on power with an external display.
cd "$(dirname "$0")/.." || exit 1
LOGDIR="$HOME/Library/Logs/AXON"
mkdir -p "$LOGDIR"
echo $$ > "$LOGDIR/supervisor.pid"
/usr/bin/caffeinate -is -w $$ &
child=""
trap 'echo "$(date -u +%FT%TZ) supervisor stopping"; [ -n "$child" ] && kill "$child" 2>/dev/null; wait "$child" 2>/dev/null; rm -f "$LOGDIR/supervisor.pid"; exit 0' TERM INT
while :; do
  echo "$(date -u +%FT%TZ) supervisor: starting AXON"
  AXON_SERVE_WEB=1 bun run server/index.ts &
  child=$!
  wait "$child"
  code=$?
  echo "$(date -u +%FT%TZ) supervisor: AXON exited with code $code; restarting in 5s"
  sleep 5
done
