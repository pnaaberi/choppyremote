#!/usr/bin/env bash
# Removes ChoppyRemote from this computer. The desktop session and its
# programs are not touched; only remote access goes away.
#
#   scripts/uninstall.sh            remove the services, the published port and
#                                   the installed releases; keep the settings and
#                                   the password, so a reinstall picks them up
#   scripts/uninstall.sh --purge    also remove the settings, the password and
#                                   the improved krfb build
#   scripts/uninstall.sh --dry-run  only show what would be removed
#   --yes                           do not ask first
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib.sh
. scripts/lib.sh

purge=no dry_run=no assume_yes=no
for argument in "$@"; do
    case "$argument" in
        --purge) purge=yes ;;
        --dry-run) dry_run=yes ;;
        --yes) assume_yes=yes ;;
        *) fail "unknown option $argument" ;;
    esac
done

if [ -f "$CONFIG" ]; then
    PORT=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["listen"]["port"])' "$CONFIG")
fi
units=(choppyremote-krfb-watch.timer choppyremote-krfb-watch.service choppyremote-gateway.service
       choppyremote-vnc.service app-org.kde.krfb@choppyremote.service)
paths=("$SERVICE_DIR")
[ "$purge" = no ] || paths+=("$(dirname "$CONFIG")" "$STATE_DIR")

say "This removes from this computer:"
for unit in "${units[@]}"; do [ -f "$UNIT_DIR/$unit" ] && say "  service $unit"; done
{ [ "$(config_access)" = local ] || ! command -v tailscale >/dev/null; } || say "  Tailscale Serve port $PORT (only that port; other routes stay)"
for path in "${paths[@]}"; do [ -e "$path" ] && say "  $path"; done
[ "$purge" = yes ] || say "Kept: $(dirname "$CONFIG") and $STATE_DIR (settings and password; --purge removes them)"

[ "$dry_run" = no ] || exit 0
if [ "$assume_yes" = no ]; then
    [ -t 0 ] || fail "not a terminal: add --yes to confirm"
    read -r -p "Remove? [y/N] " answer
    [ "$answer" = y ] || [ "$answer" = Y ] || { say "Nothing changed."; exit 0; }
fi

for unit in "${units[@]}"; do
    if [ -f "$UNIT_DIR/$unit" ]; then
        systemctl --user disable --now "$unit" 2>/dev/null || true
        rm -f "$UNIT_DIR/$unit"
    fi
done
systemctl --user daemon-reload

# Remove the port only if it points at this gateway.
if command -v tailscale >/dev/null && tailscale serve status --json 2>/dev/null | python3 -c '
import json, sys
port = sys.argv[1]
web = json.load(sys.stdin).get("Web") or {}
for host, entry in web.items():
    if host.endswith(":" + port):
        for handler in (entry.get("Handlers") or {}).values():
            if handler.get("Proxy") == "http://127.0.0.1:" + port:
                sys.exit(0)
sys.exit(1)
' "$PORT"; then
    tailscale serve --https="$PORT" off >/dev/null
    say "removed Tailscale Serve port $PORT"
fi

for path in "${paths[@]}"; do rm -rf "${path:?}"; done
say "Done. The desktop and its programs keep running; remote access is gone."
[ "$purge" = yes ] || say "Settings and password were kept; scripts/install.sh would reuse them."
