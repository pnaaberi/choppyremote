#!/usr/bin/env bash
# Installs or updates ChoppyRemote on this machine for a KDE Plasma desktop on
# Wayland: the gateway, and krfb (KDE Desktop Sharing, patched) in a private
# network namespace. Run on the computer to be controlled, as the desktop
# user. scripts/install.sh calls it. See docs/choppypc.md for the design.
#
#   scripts/install-kde.sh --allow laptop,phone [--name "Den PC"]   first install
#   scripts/install-kde.sh --no-tailscale [--name "Den PC"]         first install, no Tailscale
#   scripts/install-kde.sh                                           update
#   scripts/install-kde.sh --rollback                                previous release
#
# What it changes:
#   ~/services/web/choppyremote/              releases/, current, run-krfb.sh
#   ~/.config/choppyremote/config.json        created once, never overwritten
#   ~/.local/share/choppyremote/krfb/         krfb's private settings, created once
#   ~/.local/share/choppyremote/krfb-app/     the patched krfb (scripts/build-krfb.sh)
#   ~/.config/systemd/user/choppyremote-gateway.service
#   ~/.config/systemd/user/app-org.kde.krfb@choppyremote.service
#   one Tailscale Serve HTTPS port (added; other routes are not touched),
#   unless installed with --no-tailscale (docs/getting-started.md)
#
# Needs krfb and socat; to build the patched krfb also extra-cmake-modules,
# plasma-wayland-protocols and kdoctools. The desktop password is set with
# deploy/choppypc/set-password.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$(pwd)
# shellcheck source=lib.sh
. scripts/lib.sh

KRFB_DIR="$STATE_DIR/krfb"
GATEWAY_UNIT=choppyremote-gateway.service
KRFB_UNIT=app-org.kde.krfb@choppyremote.service
WATCH_UNIT=choppyremote-krfb-watch.service
WATCH_TIMER=choppyremote-krfb-watch.timer

allow='' name='' local_access=no
while [ $# -gt 0 ]; do
    case "$1" in
        --allow) allow=${2:?--allow needs a comma-separated list of Tailscale device names}; shift ;;
        --name) name=${2:?--name needs a name}; shift ;;
        --no-tailscale) local_access=yes ;;
        --rollback) rollback "$GATEWAY_UNIT"; exit 0 ;;
        *) fail "unknown option $1" ;;
    esac
    shift
done

for program in krfb socat; do
    command -v "$program" >/dev/null || fail "$program is not installed: $(package_command) krfb socat"
done
node_ok || fail "Node 22 or newer is needed for the gateway: $(package_command) nodejs"
node=$(node_path)
[ -z "$(git status --porcelain)" ] || fail "commit or stash changes first: the release is named after the Git revision"

version=$(build_release)
say "installing $version"
umask 077
changed=no
krfb_changed=no

# The patched krfb shows the host's real cursor and updates about 60 times a
# second. It is rebuilt when the packages it was built against changed;
# without the build tools the system krfb runs instead.
if ! scripts/build-krfb.sh --check; then
    if [ -d /usr/share/ECM ]; then
        scripts/build-krfb.sh
        krfb_changed=yes
    else
        warn "the patched krfb is missing or out of date and the build tools are not installed;"
        warn "the system krfb runs meanwhile (no host cursor). $(package_command) extra-cmake-modules plasma-wayland-protocols kdoctools"
    fi
fi

mkdir -p "$SERVICE_DIR/releases"
rsync -a --delete dist/ "$SERVICE_DIR/releases/$version/"
install_docs "$repo"

if [ ! -f "$CONFIG" ]; then
    if [ "$local_access" = yes ]; then
        write_config "${name:-$(hostname -s)}" krfb "" "app-org.kde.krfb@choppyremote" local
    else
        [ -n "$allow" ] || fail "first install: name the devices that may connect, e.g. --allow laptop,phone (or --no-tailscale)"
        write_config "${name:-$(hostname -s)}" krfb "$allow" "app-org.kde.krfb@choppyremote"
    fi
elif [ -n "$allow" ]; then
    warn "$CONFIG exists; --allow was ignored. Edit allowedNodes there and restart $GATEWAY_UNIT."
fi

if [ ! -f "$KRFB_DIR/config/krfbrc" ]; then
    mkdir -p "$KRFB_DIR/config" "$KRFB_DIR/state"
    chmod 700 "$STATE_DIR" "$KRFB_DIR"
    install -m 600 deploy/choppypc/krfbrc "$KRFB_DIR/config/krfbrc"
    say "created $KRFB_DIR/config/krfbrc"
fi

if render_unit "deploy/choppypc/$GATEWAY_UNIT" "$GATEWAY_UNIT" -e "s#/usr/bin/node #$node #"; then
    changed=yes
fi
if render_unit "deploy/choppypc/$KRFB_UNIT" "$KRFB_UNIT" -e 's#^$##'; then
    changed=yes krfb_changed=yes
fi
# The watchdog that restarts krfb when KDE ends its screen stream.
for unit in "$WATCH_UNIT" "$WATCH_TIMER"; do
    if render_unit "deploy/choppypc/$unit" "$unit" -e 's#^$##'; then changed=yes; fi
done
install -m 755 deploy/choppypc/krfb-watch.sh "$SERVICE_DIR/krfb-watch.sh"
if ! cmp -s deploy/choppypc/run-krfb.sh "$SERVICE_DIR/run-krfb.sh.installed" 2>/dev/null; then
    krfb_changed=yes
fi
[ $changed = no ] || systemctl --user daemon-reload

old=$(activate_release "$version")
systemctl --user enable --quiet "$GATEWAY_UNIT" "$KRFB_UNIT"
systemctl --user enable --now --quiet "$WATCH_TIMER"
systemctl --user restart "$GATEWAY_UNIT"
# The broadcast relay runs from the same release; restart it too when installed.
if systemctl --user is-enabled --quiet choppyremote-stream.service 2>/dev/null; then
    systemctl --user restart choppyremote-stream.service
    systemctl --user try-restart choppyremote-overlay.service 2>/dev/null || true
fi
# krfb is restarted only when its own unit or script changed: a restart drops
# viewers, and until the permission is remembered KDE asks again at the screen.
if [ $krfb_changed = yes ]; then
    install -m 755 "$repo/deploy/choppypc/run-krfb.sh" "$SERVICE_DIR/run-krfb.sh"
    cp "$repo/deploy/choppypc/run-krfb.sh" "$SERVICE_DIR/run-krfb.sh.installed"
fi
if ! systemctl --user is-active --quiet "$KRFB_UNIT"; then
    systemctl --user start "$KRFB_UNIT"
elif [ $krfb_changed = yes ]; then
    systemctl --user try-restart "$KRFB_UNIT"
fi
prune_releases "$version" "$old"

wait_for_gateway || fail "the gateway did not start; see: journalctl --user -u $GATEWAY_UNIT -n 30"
curl -fsS --max-time 5 "http://127.0.0.1:$PORT/healthz"; echo
if [ "$(config_access)" = local ]; then
    tunnel_hint
else
    ensure_serve_port
fi

if ! grep -q '^unattendedPassword=' "$KRFB_DIR/config/krfbrc"; then
    say "No desktop password yet. Set it with: deploy/choppypc/set-password.sh"
fi
origin=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["publicOrigin"])' "$CONFIG")
say "installed $version: $origin/"
