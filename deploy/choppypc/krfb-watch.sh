#!/bin/bash
# Restarts krfb when its screen stream is gone. Run once a minute by
# choppyremote-krfb-watch.timer.
#
# Why: when KDE ends the screen cast (seen after a graphics-buffer failure in
# KWin), krfb keeps running with no picture, and viewers see a black screen
# until krfb is restarted. With the permission remembered (krfbstaterc holds
# a restore token), a restart brings the stream back without asking at the
# computer.
#
# It does nothing while krfb is not running, during krfb's first minute,
# while no permission is remembered (a restart would only show KDE's dialog
# again), and within 10 minutes of its own last restart, so it cannot loop.
set -uo pipefail

unit=app-org.kde.krfb@choppyremote.service
state="$HOME/.local/share/choppyremote/krfb/state/krfbstaterc"
stamp="$HOME/.local/share/choppyremote/krfb/watch-last-restart"

systemctl --user is-active --quiet "$unit" || exit 0
grep -q '^RestoreToken=.' "$state" 2>/dev/null || exit 0

started=$(systemctl --user show "$unit" -p ActiveEnterTimestampMonotonic --value)
now=$(awk '{printf "%d", $1 * 1000000}' /proc/uptime)
[ $((now - started)) -ge 60000000 ] || exit 0

if pw-dump 2>/dev/null | python3 -c '
import json, sys
for node in json.load(sys.stdin):
    props = (node.get("info") or {}).get("props") or {}
    if node.get("type", "").endswith("Node") and props.get("node.name") == "krfb":
        sys.exit(0)
sys.exit(1)
'; then
    exit 0
fi

last=$(cat "$stamp" 2>/dev/null || echo 0)
if [ $(( $(date +%s) - last )) -lt 600 ]; then
    echo "krfb still has no screen stream after a restart; not restarting again for now"
    exit 0
fi
date +%s > "$stamp"
echo "krfb has no screen stream; restarting it"
systemctl --user restart "$unit"
