#!/usr/bin/env bash
# Says, in plain words, whether ChoppyRemote on this computer works and what
# to do if not. Run it on the computer that is being controlled. Changes
# nothing; reads no password.
#
#   scripts/check.sh
set -uo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib.sh
. scripts/lib.sh

failed=0
ok() { printf '  ok    %s\n' "$*"; }
bad() { printf '  FIX   %s\n' "$1"; [ $# -lt 2 ] || printf '        %s\n' "${@:2}"; failed=$((failed + 1)); }

say "Checking ChoppyRemote on this computer"

if [ ! -f "$CONFIG" ]; then
    bad "not installed here (no $CONFIG)" "Run: scripts/install.sh"
    exit 1
fi
summary=$(python3 -c '
import json, sys
c = json.load(open(sys.argv[1]))
m = c.get("machine") or {}
print("\t".join([c.get("engine", "x11vnc"), c.get("publicOrigin", ""), str(c["listen"]["port"]),
                 m.get("name", "ChoppyMini"), ",".join(c.get("allowedNodes", [])) or "-", c.get("access", "tailscale")]))
' "$CONFIG" 2>/dev/null) || { bad "the configuration $CONFIG is not valid JSON" "Fix it, or move it away and run scripts/install.sh"; exit 1; }
IFS=$'\t' read -r engine origin PORT machine allowed access <<< "$summary"
if [ "$access" = local ]; then
    ok "$machine, desktop server $engine, no Tailscale (this computer and SSH tunnels only)"
else
    ok "$machine, desktop server $engine, allowed devices: $allowed"
fi

if [ "$engine" = krfb ]; then
    vnc_unit=app-org.kde.krfb@choppyremote.service
else
    vnc_unit=choppyremote-vnc.service
fi

# The gateway.
if systemctl --user is-active --quiet choppyremote-gateway.service; then
    ok "gateway service running"
else
    bad "the gateway service is not running" "systemctl --user restart choppyremote-gateway" "journalctl --user -u choppyremote-gateway -n 30"
fi
if curl -fsS --max-time 3 -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; then
    ok "gateway answers on 127.0.0.1:$PORT"
else
    bad "the gateway does not answer on 127.0.0.1:$PORT" "journalctl --user -u choppyremote-gateway -n 30"
fi

# The desktop server and its private socket.
if systemctl --user is-active --quiet "$vnc_unit"; then
    ok "desktop server running ($vnc_unit)"
else
    bad "the desktop server is not running" "Someone must be logged in to the desktop at the computer." "systemctl --user status '$vnc_unit'"
fi
socket="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/choppyremote/vnc.sock"
if python3 -c '
import socket, sys
s = socket.socket(socket.AF_UNIX); s.settimeout(2); s.connect(sys.argv[1])
sys.exit(0 if s.recv(12).startswith(b"RFB ") else 1)
' "$socket" 2>/dev/null; then
    ok "desktop server answers on its private socket"
else
    bad "the desktop server does not answer on $socket" "systemctl --user restart '$vnc_unit'"
fi

# The password, without reading it.
if [ "$engine" = krfb ]; then
    if grep -q '^unattendedPassword=' "$STATE_DIR/krfb/config/krfbrc" 2>/dev/null; then
        ok "desktop password set"
    else
        bad "no desktop password yet" "deploy/choppypc/set-password.sh"
    fi
    if [ -x scripts/build-krfb.sh ] && [ -d "$STATE_DIR/krfb-app" ]; then
        if scripts/build-krfb.sh --check >/dev/null 2>&1; then
            ok "improved krfb is current"
        else
            bad "the improved krfb is out of date after a system update (the plain one runs meanwhile)" "scripts/install.sh"
        fi
    fi
else
    if [ -f "$STATE_DIR/vnc.passwd" ]; then
        ok "desktop password set"
    else
        bad "no desktop password yet" "deploy/set-password.sh"
    fi
fi

# Without Tailscale there is nothing published to check: the loopback answer
# above is the whole path, and a tunnel is the viewer's side of it.
if [ "$access" = local ]; then
    if command -v tailscale >/dev/null && tailscale serve status --json 2>/dev/null |
        python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if sys.argv[1] in (d.get("TCP") or {}) else 1)' "$PORT"; then
        bad "Tailscale Serve publishes port $PORT, but this installation is set up without Tailscale (the gateway refuses those requests)" "tailscale serve --https=$PORT off"
    fi
    say ""
    if [ "$failed" -eq 0 ]; then
        say "All good."
        tunnel_hint
        exit 0
    fi
    say "$failed thing(s) to fix, listed above as FIX."
    exit 1
fi

# Tailscale and the published port.
eval "$(tailscale_facts)"
if [ "${TS_STATE:-}" = Running ]; then
    ok "Tailscale connected as ${TS_LOGIN:-?}"
else
    bad "Tailscale is not connected (${TS_STATE:-not running})" "sudo tailscale up"
fi
if tailscale serve status --json 2>/dev/null |
    python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if sys.argv[1] in (d.get("TCP") or {}) else 1)' "$PORT"; then
    ok "Tailscale Serve publishes port $PORT to the tailnet"
else
    bad "Tailscale Serve does not publish port $PORT" "scripts/install.sh (it adds the port), or: tailscale serve --bg --https=$PORT http://127.0.0.1:$PORT"
fi
if tailscale serve status --json 2>/dev/null |
    python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if any(k.endswith(":"+sys.argv[1]) for k in (d.get("AllowFunnel") or {})) else 1)' "$PORT"; then
    bad "port $PORT is on Tailscale Funnel, which opens it to the internet" "tailscale funnel --https=$PORT off"
fi
if curl -fsS --max-time 8 -o /dev/null "$origin/healthz" 2>/dev/null; then
    ok "reachable at $origin/"
else
    bad "$origin/ does not answer from here" "Check that HTTPS certificates are on in the Tailscale admin console (DNS page)."
fi

say ""
if [ "$failed" -eq 0 ]; then
    say "All good. Open $origin/ on an allowed device: $allowed"
    exit 0
fi
say "$failed thing(s) to fix, listed above as FIX."
exit 1
