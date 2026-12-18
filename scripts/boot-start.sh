#!/bin/sh
# Start AXON when the Mac boots, not when you log in. Since Dec 9 AXON has run as a launch agent
# (~/Library/LaunchAgents/com.axon.server.plist), and agents start only at login. On Dec 17 the Mac restarted for a
# macOS update at 00:35 and AXON stayed down until the login at 07:44. This moves the same job to a launch daemon,
# which starts once the disk is unlocked, running as you (not root), with the same command, folder and log.
#
#   sudo sh scripts/boot-start.sh install     switch from the login agent to the boot daemon
#   sudo sh scripts/boot-start.sh uninstall   switch back to the login agent
#   sh scripts/boot-start.sh status           which one is running
#   sh scripts/boot-start.sh plist            print the daemon plist it would install
#
# FileVault: with it on, a cold boot or power cut still waits at the unlock screen for your password, and nothing
# can start before that. Restarts that unlock the disk for you (macOS updates, `sudo fdesetup authrestart`) bring
# AXON up at the login window. Only one copy may ever run: install stops and parks the agent before it starts the
# daemon, and puts everything back if AXON doesn't answer within 3 minutes. Paper money only.
set -u
LABEL=com.axon.server
DAEMON=/Library/LaunchDaemons/$LABEL.plist
REPO=$(cd "$(dirname "$0")/.." && pwd -P)
U=${SUDO_USER:-$(id -un)}
UID_=$(id -u "$U")
HOMEDIR=$(dscl . -read "/Users/$U" NFSHomeDirectory | awk '{print $2}')
AGENT=$HOMEDIR/Library/LaunchAgents/$LABEL.plist
PARKED=$AGENT.disabled
LOG=$HOMEDIR/Library/Logs/AXON/server.log
BUN=$HOMEDIR/.bun/bin/bun
URL=http://127.0.0.1:7340/api/bot/today

say() { echo "boot-start: $*"; }
up() { curl -s -m 5 -o /dev/null -w '%{http_code}' "$URL" 2>/dev/null | grep -q 200; }
need_root() { [ "$(id -u)" = 0 ] || { say "run this with sudo: sudo sh scripts/boot-start.sh $1"; exit 1; }; }
port_free() { i=0; while lsof -nP -iTCP:7340 -sTCP:LISTEN >/dev/null 2>&1; do i=$((i + 1)); [ $i -gt 30 ] && return 1; sleep 1; done; }
wait_up() { i=0; while ! up; do i=$((i + 1)); [ $i -gt 36 ] && return 1; sleep 5; done; }

agent_back() {
  [ -f "$PARKED" ] && mv "$PARKED" "$AGENT"
  launchctl bootstrap "gui/$UID_" "$AGENT" 2>/dev/null || launchctl kickstart -k "gui/$UID_/$LABEL" 2>/dev/null
}

status() {
  if launchctl print "system/$LABEL" >/dev/null 2>&1; then say "running as the boot daemon ($DAEMON)"
  elif launchctl print "gui/$UID_/$LABEL" >/dev/null 2>&1; then say "running as the login agent ($AGENT)"
  else say "not loaded"; fi
  if up; then say "AXON answers on :7340"; else say "AXON is not answering on :7340"; fi
}

plist() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$LABEL</string>
    <!-- AXON paper-trading terminal, started at boot as $U (scripts/boot-start.sh). caffeinate keeps the Mac from
         sleeping while the server runs (-w: it exits with the server). Paper money only. -->
    <key>UserName</key><string>$U</string>
    <key>GroupName</key><string>staff</string>
    <key>InitGroups</key><true/>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/sh</string>
        <string>-c</string>
        <string>/usr/bin/caffeinate -is -w \$\$ &amp; exec $BUN run server/index.ts</string>
    </array>
    <key>WorkingDirectory</key><string>$REPO</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>AXON_SERVE_WEB</key><string>1</string>
        <key>HOME</key><string>$HOMEDIR</string>
        <key>USER</key><string>$U</string>
        <key>PATH</key><string>$HOMEDIR/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
    <key>StandardOutPath</key><string>$LOG</string>
    <key>StandardErrorPath</key><string>$LOG</string>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>ThrottleInterval</key><integer>15</integer>
    <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
EOF
}

install() {
  need_root install
  [ "$U" != root ] || { say "run it with sudo from your own account, not as root"; exit 1; }
  [ -x "$BUN" ] || { say "no bun at $BUN"; exit 1; }
  [ -f "$REPO/server/index.ts" ] || { say "no AXON checkout at $REPO"; exit 1; }
  if launchctl print "system/$LABEL" >/dev/null 2>&1; then say "already installed"; status; exit 0; fi
  tmp=$(mktemp)
  plist > "$tmp"
  plutil -lint "$tmp" >/dev/null || { say "generated plist is invalid"; rm -f "$tmp"; exit 1; }

  say "stopping the login agent"
  launchctl bootout "gui/$UID_/$LABEL" 2>/dev/null
  [ -f "$AGENT" ] && mv "$AGENT" "$PARKED"
  if ! port_free; then say "something still listens on :7340; putting the agent back"; agent_back; rm -f "$tmp"; exit 1; fi

  say "starting the boot daemon"
  /usr/bin/install -m 644 -o root -g wheel "$tmp" "$DAEMON" && rm -f "$tmp"
  launchctl bootstrap system "$DAEMON"
  if wait_up; then
    say "done: AXON is up as the boot daemon. The login agent is parked at $PARKED."
    status
  else
    say "AXON did not answer within 3 minutes; undoing. Last log lines:"
    tail -n 15 "$LOG"
    launchctl bootout "system/$LABEL" 2>/dev/null
    rm -f "$DAEMON"
    port_free
    agent_back
    say "back on the login agent"
    exit 1
  fi
}

uninstall() {
  need_root uninstall
  launchctl bootout "system/$LABEL" 2>/dev/null
  rm -f "$DAEMON"
  port_free
  agent_back
  wait_up && say "back on the login agent" || say "the login agent is loaded but AXON is not answering yet; check $LOG"
}

case "${1:-status}" in
  install) install ;;
  uninstall) uninstall ;;
  status) status ;;
  plist) plist ;;
  *) echo "usage: sudo sh scripts/boot-start.sh install|uninstall, or sh scripts/boot-start.sh status"; exit 1 ;;
esac
