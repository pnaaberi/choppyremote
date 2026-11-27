#!/usr/bin/env bash
# Adds Broadcast to an installed ChoppyRemote (Tailscale installations only):
# the relay service, its configuration, and the gateway's link to it.
# Run after scripts/install-kde.sh (or install-x11.sh) has installed the
# current release. See docs/broadcast.md.
#
#   scripts/install-broadcast.sh            install or update
#   scripts/install-broadcast.sh --remove   stop the relay and remove Broadcast
#
# What it changes:
#   ~/.config/choppyremote/stream.json                   created once
#   ~/.config/choppyremote/config.json                   adds "broadcast" (backup next to it)
#   ~/.config/systemd/user/choppyremote-stream.service
#
# Nothing becomes public here. Tailscale Funnel is turned on for the one
# configured port only while the owner runs a broadcast from the page, and off
# when it stops.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib.sh
. scripts/lib.sh

STREAM_UNIT=choppyremote-stream.service
OVERLAY_UNIT=choppyremote-overlay.service
GATEWAY_UNIT=choppyremote-gateway.service
STREAM_CONFIG="$HOME/.config/choppyremote/stream.json"
FUNNEL_PORT=10000
runtime="/run/user/$(id -u)/choppyremote-broadcast"
owner_socket="$runtime/owner.sock"
public_socket="$runtime/public.sock"
overlay_socket="$runtime/overlay.sock"

set_gateway_broadcast() {
    [ -f "$CONFIG.bak-broadcast" ] || cp -p "$CONFIG" "$CONFIG.bak-broadcast"
    python3 - "$CONFIG" "$1" <<'PY'
import json, sys
path, socket = sys.argv[1:3]
with open(path) as f:
    config = json.load(f)
if socket:
    config["broadcast"] = {"socket": socket}
else:
    config.pop("broadcast", None)
with open(path, "w") as f:
    json.dump(config, f, indent=2)
    f.write("\n")
PY
}

if [ "${1:-}" = --remove ]; then
    systemctl --user disable --now --quiet "$OVERLAY_UNIT" "$STREAM_UNIT" 2>/dev/null || true
    tailscale funnel --https="$FUNNEL_PORT" off >/dev/null 2>&1 || true
    set_gateway_broadcast ""
    systemctl --user restart "$GATEWAY_UNIT"
    say "Broadcast removed. $STREAM_CONFIG is kept."
    exit 0
fi

[ -f "$CONFIG" ] || fail "install ChoppyRemote first (scripts/install.sh)"
[ "$(config_access)" != local ] || fail "Broadcast needs Tailscale Funnel; this installation runs without Tailscale"
[ -f "$SERVICE_DIR/current/stream.mjs" ] || fail "the installed release has no relay; update it first with scripts/install-choppypc.sh"
node=$(node_path) || fail "Node 22 or newer is needed"

# The Funnel port must be free or already the relay's.
serve_status=$(tailscale serve status --json 2>/dev/null) || fail "cannot read 'tailscale serve status'; is tailscaled running and this user its operator?"
printf '%s' "$serve_status" | python3 -c '
import json, sys
port, target = sys.argv[1], sys.argv[2]
status = json.loads(sys.stdin.read() or "{}") or {}
if port in {str(p) for p in (status.get("TCP") or {})}:
    for host, web in (status.get("Web") or {}).items():
        if host.endswith(":" + port):
            proxies = [h.get("Proxy") for h in (web.get("Handlers") or {}).values()]
            sys.exit(0 if proxies == [target] else 1)
    sys.exit(1)
' "$FUNNEL_PORT" "unix:$public_socket" || fail "Tailscale port $FUNNEL_PORT already serves something else; Broadcast needs it"


if [ ! -f "$STREAM_CONFIG" ]; then
    dns=$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')
    umask 077
    python3 - "$STREAM_CONFIG" "https://$dns:$FUNNEL_PORT" "$owner_socket" "$public_socket" "$FUNNEL_PORT" <<'PY'
import json, sys
path, origin, socket, public_socket, funnel_port = sys.argv[1:6]
config = {
    "listen": {"socket": public_socket},
    "publicOrigin": origin,
    "ownerSocket": socket,
    "funnel": {"port": int(funnel_port)},
    "maxViewers": 5,
    "iceServers": [{"urls": "stun:stun.cloudflare.com:3478"}],
}
with open(path, "w") as f:
    json.dump(config, f, indent=2)
    f.write("\n")
PY
    say "created $STREAM_CONFIG"
fi

# Releases before the sandboxed unit listened on a loopback port, which the
# unit (no network) no longer allows: move such a file to the socket.
python3 - "$STREAM_CONFIG" "$public_socket" "$overlay_socket" <<'PY'
import json, sys
path, socket, overlay = sys.argv[1:4]
with open(path) as f:
    config = json.load(f)
changed = False
if "socket" not in config.get("listen", {}):
    config["listen"] = {"socket": socket}
    changed = True
    print(f"moved the relay in {path} to {socket}")
if "overlaySocket" not in config:
    config["overlaySocket"] = overlay
    changed = True
    print(f"added the on-screen overlay socket to {path}")
if changed:
    with open(path, "w") as f:
        json.dump(config, f, indent=2)
        f.write("\n")
PY

if render_unit "deploy/$STREAM_UNIT" "$STREAM_UNIT" -e "s#/usr/bin/node #$node #"; then
    systemctl --user daemon-reload
fi
systemctl --user enable --quiet "$STREAM_UNIT"
systemctl --user restart "$STREAM_UNIT"

# The on-screen overlay needs a desktop session and PyQt6; without either,
# Broadcast works and viewers' cursors show only on their pages.
if [ -n "$(systemctl --user show-environment | sed -n 's/^DISPLAY=//p')" ] && python3 -c 'import PyQt6.QtWidgets' 2>/dev/null; then
    if render_unit "deploy/$OVERLAY_UNIT" "$OVERLAY_UNIT" -e 's#^$##'; then systemctl --user daemon-reload; fi
    systemctl --user enable --quiet "$OVERLAY_UNIT"
    systemctl --user restart "$OVERLAY_UNIT"
else
    warn "no desktop session or no PyQt6: viewers' cursors will not show on this screen ($(package_command) python-pyqt6)"
fi

if ! python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("broadcast") else 1)' "$CONFIG"; then
    set_gateway_broadcast "$owner_socket"
    say "added Broadcast to $CONFIG (backup: $CONFIG.bak-broadcast)"
fi
systemctl --user restart "$GATEWAY_UNIT"

for _ in 1 2 3 4 5 6 7 8 9 10; do
    curl -fsS --max-time 2 --unix-socket "$public_socket" http://relay/healthz >/dev/null 2>&1 && break
    sleep 0.5
done
curl -fsS --max-time 5 --unix-socket "$public_socket" http://relay/healthz || fail "the relay did not start; see: journalctl --user -u $STREAM_UNIT -n 30"
echo
wait_for_gateway || fail "the gateway did not start; see: journalctl --user -u $GATEWAY_UNIT -n 30"
say "Broadcast is ready. Open ChoppyRemote and use the Broadcast button in the toolbar."
