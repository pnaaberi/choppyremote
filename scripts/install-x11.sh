#!/usr/bin/env bash
# Installs or updates ChoppyRemote on this machine for an X11 desktop: the
# gateway, and x11vnc attached to the logged-in session. Run on the computer
# to be controlled, as the desktop user. scripts/install.sh calls it; so does
# scripts/deploy.sh, over SSH.
#
#   scripts/install-x11.sh --allow laptop,phone [--name "Den PC"]   first install
#   scripts/install-x11.sh --no-tailscale [--name "Den PC"]         first install, no Tailscale
#   scripts/install-x11.sh                                           update
#   scripts/install-x11.sh --release VERSION   use releases/VERSION already in place
#   scripts/install-x11.sh --rollback          previous release
#
# What it changes:
#   ~/services/web/choppyremote/            releases/, current, previous-release
#   ~/.config/choppyremote/config.json      created once, never overwritten
#   ~/.local/share/choppyremote/vnc.passwd  the desktop password, created once
#   ~/.config/systemd/user/choppyremote-{vnc,gateway}.service
#   one Tailscale Serve HTTPS port (added; other routes are not touched),
#   unless installed with --no-tailscale (docs/getting-started.md)
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$(pwd)
# shellcheck source=lib.sh
. scripts/lib.sh

GATEWAY_UNIT=choppyremote-gateway.service
VNC_UNIT=choppyremote-vnc.service

allow='' name='' local_access=no release=''
while [ $# -gt 0 ]; do
    case "$1" in
        --allow) allow=${2:?--allow needs a comma-separated list of Tailscale device names}; shift ;;
        --name) name=${2:?--name needs a name}; shift ;;
        --no-tailscale) local_access=yes ;;
        --release) release=${2:?--release needs a version}; shift ;;
        --rollback) rollback "$GATEWAY_UNIT"; exit 0 ;;
        *) fail "unknown option $1" ;;
    esac
    shift
done

command -v x11vnc >/dev/null || fail "x11vnc is not installed: $(package_command) x11vnc"
node_ok || fail "Node 22 or newer is needed for the gateway: $(package_command) nodejs"
node=$(node_path)
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
umask 077

if [ -n "$release" ]; then
    version=$release
    [ -d "$SERVICE_DIR/releases/$version" ] || fail "no release $version in $SERVICE_DIR/releases"
else
    [ -z "$(git status --porcelain)" ] || fail "commit or stash changes first: the release is named after the Git revision"
    version=$(build_release)
    mkdir -p "$SERVICE_DIR/releases"
    rsync -a --delete dist/ "$SERVICE_DIR/releases/$version/"
fi
say "installing $version"
install_docs "$repo"

if [ ! -f "$CONFIG" ]; then
    if [ "$local_access" = yes ]; then
        write_config "${name:-$(hostname -s)}" x11vnc "" "choppyremote-vnc" local
    else
        [ -n "$allow" ] || fail "first install: name the devices that may connect, e.g. --allow laptop,phone (or --no-tailscale)"
        write_config "${name:-$(hostname -s)}" x11vnc "$allow" "choppyremote-vnc"
    fi
elif [ -n "$allow" ] && [ "$repo" != "$SERVICE_DIR" ]; then
    warn "$CONFIG exists; --allow was ignored. Edit allowedNodes there and restart $GATEWAY_UNIT."
fi

if [ ! -f "$STATE_DIR/vnc.passwd" ]; then
    if [ -t 0 ]; then
        say "Choose the desktop password viewers will type (first 8 characters count):"
        deploy/set-password.sh
    else
        deploy/set-password.sh --generate
    fi
fi

# The display and its X authority come from the session. A stable file under
# the home folder is named; anything else (display managers put it in /run
# with a new name each login) is left for x11vnc to find with -auth guess.
display=$(session_env DISPLAY)
xauth=$(session_env XAUTHORITY)
[ -n "$display" ] || display=:0
if [ "$xauth" = "$HOME/.Xauthority" ]; then
    auth='%h/.Xauthority'
elif [ -z "$xauth" ] || [ "${xauth#"$HOME"/}" = "$xauth" ]; then
    auth=guess
else
    auth="$xauth"
fi

changed=no vnc_changed=no
if render_unit deploy/choppyremote-vnc.service "$VNC_UNIT" \
    -e "s#-display :0#-display $display#" -e "s#-auth %h/.Xauthority#-auth $auth#"; then
    changed=yes vnc_changed=yes
fi
if render_unit deploy/choppyremote-gateway.service "$GATEWAY_UNIT" -e "s#/usr/bin/node #$node #"; then
    changed=yes
fi
[ $changed = no ] || systemctl --user daemon-reload

old=$(activate_release "$version")
systemctl --user enable --quiet "$VNC_UNIT" "$GATEWAY_UNIT"
systemctl --user restart "$GATEWAY_UNIT"
if systemctl --user is-enabled --quiet choppyremote-stream.service 2>/dev/null; then
    systemctl --user restart choppyremote-stream.service
fi
if ! systemctl --user is-active --quiet "$VNC_UNIT"; then
    systemctl --user start "$VNC_UNIT"
elif [ $vnc_changed = yes ]; then
    systemctl --user try-restart "$VNC_UNIT"
fi
prune_releases "$version" "$old"

wait_for_gateway || fail "the gateway did not start; see: journalctl --user -u $GATEWAY_UNIT -n 30"
curl -fsS --max-time 5 "http://127.0.0.1:$PORT/healthz"; echo
if [ "$(config_access)" = local ]; then
    tunnel_hint
else
    ensure_serve_port
fi

origin=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["publicOrigin"])' "$CONFIG")
say "installed $version: $origin/"
