#!/usr/bin/env bash
# Sets up ChoppyRemote on this computer, so its desktop can be controlled from
# your other devices' browsers, over Tailscale or, with --no-tailscale,
# through an SSH tunnel. Run it on the computer to be
# controlled, as the user who is logged in to its desktop, from a clone of
# this repository. See docs/getting-started.md.
#
#   scripts/install.sh                      check, ask, install (or update)
#   scripts/install.sh --check-only         only report what is missing
#   scripts/install.sh --name "Den PC" --allow laptop,phone --yes
#                                           no questions
#   scripts/install.sh --no-tailscale       no Tailscale: reach it on this
#                                           computer or through an SSH tunnel
#
# It never uses sudo: when something must be installed or allowed as root, it
# prints the command for you to run, and stops.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib.sh
. scripts/lib.sh

check_only=no assume_yes=no name='' allow='' local_access=no
while [ $# -gt 0 ]; do
    case "$1" in
        --check-only) check_only=yes ;;
        --yes) assume_yes=yes ;;
        --no-tailscale) local_access=yes ;;
        --name) name=${2:?--name needs a name}; shift ;;
        --allow) allow=${2:?--allow needs a comma-separated list of Tailscale device names}; shift ;;
        -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
        *) fail "unknown option $1" ;;
    esac
    shift
done

# An update keeps the way the installation is reached.
if [ -f "$CONFIG" ]; then
    installed_access=$(config_access)
    if [ "$local_access" = yes ] && [ "$installed_access" != local ]; then
        fail "this computer is already set up with Tailscale ($CONFIG). To switch, run scripts/uninstall.sh --purge first."
    fi
    [ "$installed_access" != local ] || local_access=yes
fi
[ "$local_access" = no ] || [ -z "$allow" ] || fail "--allow lists Tailscale devices; it cannot be combined with --no-tailscale"

problems=0
ok() { printf '  ok    %s\n' "$*"; }
bad() { printf '  NEEDS %s\n' "$*"; problems=$((problems + 1)); }

say "Checking this computer"

# The basics every part needs.
missing_tools=()
for tool in git curl rsync python3; do command -v "$tool" >/dev/null || missing_tools+=("$tool"); done
if [ ${#missing_tools[@]} -eq 0 ]; then ok "git, curl, rsync, python3"; else bad "tools: $(package_command) ${missing_tools[*]}"; fi
if systemctl --user show-environment >/dev/null 2>&1; then ok "systemd user services"; else bad "a systemd user session (log in to the desktop as this user)"; fi
if node_ok; then ok "Node $(node_major "$(node_path)") ($(node_path))"; else bad "Node 22 or newer: $(package_command) nodejs"; fi

# Tailscale: running, with a name, and allowed to publish a port.
if [ "$local_access" = yes ]; then
    ok "no Tailscale: reached on this computer or through an SSH tunnel"
    if systemctl is-active --quiet sshd.service ssh.service sshd.socket ssh.socket 2>/dev/null; then
        ok "an SSH server is running, so other devices can open a tunnel"
    else
        warn "no SSH server seems to be running; without one, only this computer itself can open the page"
    fi
elif ! command -v tailscale >/dev/null; then
    bad "Tailscale: install it from https://tailscale.com/download and sign in, or run this again with --no-tailscale to use an SSH tunnel instead"
else
    eval "$(tailscale_facts)"
    if [ "${TS_STATE:-}" != Running ]; then
        bad "Tailscale signed in and connected (it says: ${TS_STATE:-not running}). Run: sudo tailscale up"
    elif [ -z "${TS_HOST:-}" ]; then
        bad "a Tailscale DNS name: turn on MagicDNS in the Tailscale admin console (DNS page)"
    else
        ok "Tailscale as ${TS_LOGIN:-?}, this computer is $TS_HOST"
        if tailscale serve status >/dev/null 2>&1; then
            ok "Tailscale Serve is allowed for this user"
        else
            bad "permission to publish with Tailscale Serve: sudo tailscale set --operator=\$USER"
        fi
    fi
fi

# The desktop decides the desktop server.
kind=$(desktop_kind)
case "$kind" in
    x11)
        ok "an X11 desktop ($(session_env XDG_CURRENT_DESKTOP)); it will be shared with x11vnc"
        command -v x11vnc >/dev/null && ok "x11vnc" || bad "x11vnc: $(package_command) x11vnc"
        ;;
    kde-wayland)
        ok "KDE Plasma on Wayland; it will be shared with KDE's own krfb"
        for program in krfb socat; do
            command -v "$program" >/dev/null && ok "$program" || bad "$program: $(package_command) krfb socat"
        done
        if [ -d /usr/share/ECM ]; then
            ok "build tools for the improved krfb (real cursor, smoother updates)"
        else
            warn "optional: $(package_command) extra-cmake-modules plasma-wayland-protocols kdoctools"
            warn "builds an improved krfb (real cursor, about 60 updates a second); it works without"
        fi
        ;;
    other-wayland)
        bad "a supported desktop: this is $(session_env XDG_CURRENT_DESKTOP) on Wayland. ChoppyRemote supports X11 desktops and KDE Plasma on Wayland. On GNOME, log in with 'GNOME on Xorg' from the login screen's gear menu"
        ;;
    *)
        bad "a desktop session: log in to the desktop at the computer first, then run this again (it can run over SSH after that)"
        ;;
esac

if [ "$problems" -gt 0 ]; then
    say ""
    say "$problems thing(s) to do first, listed above as NEEDS. Then run this again."
    exit 1
fi
say "Everything needed is here."
[ "$check_only" = no ] || exit 0

# Questions for a first install. An update keeps the existing answers.
if [ ! -f "$CONFIG" ]; then
    if [ -z "$name" ]; then
        default_name=$(hostname -s)
        if [ "$assume_yes" = no ] && [ -t 0 ]; then
            read -r -p "Name shown for this computer [$default_name]: " name
        fi
        name=${name:-$default_name}
    fi
    if [ -z "$allow" ] && [ "$local_access" = no ]; then
        [ "$assume_yes" = no ] && [ -t 0 ] || fail "say which devices may connect: --allow device1,device2"
        say ""
        say "Which of your devices may control this computer? Only these will get in."
        mapfile -t devices < <(tailscale status --json | python3 -c '
import json, sys
status = json.load(sys.stdin)
me = status["Self"]
for peer in (status.get("Peer") or {}).values():
    if peer.get("UserID") == me.get("UserID") and not peer.get("Tags"):
        name = (peer.get("DNSName") or peer.get("HostName") or "").split(".")[0]
        if name:
            print("%s\t%s\t%s" % (name, peer.get("OS", ""), "online" if peer.get("Online") else "offline"))
' | sort)
        [ ${#devices[@]} -gt 0 ] || fail "no other devices of yours are on this tailnet; add one, then run this again"
        for index in "${!devices[@]}"; do
            IFS=$'\t' read -r device os online <<< "${devices[$index]}"
            printf '  %2d) %-28s %-8s %s\n' $((index + 1)) "$device" "$os" "$online"
        done
        read -r -p "Numbers, separated by spaces: " picks
        chosen=()
        for pick in $picks; do
            [[ "$pick" =~ ^[0-9]+$ ]] && [ "$pick" -ge 1 ] && [ "$pick" -le ${#devices[@]} ] || fail "not a number from the list: $pick"
            chosen+=("$(cut -f1 <<< "${devices[$((pick - 1))]}")")
        done
        [ ${#chosen[@]} -gt 0 ] || fail "choose at least one device"
        allow=$(IFS=,; echo "${chosen[*]}")
    fi
fi

args=()
[ -z "$name" ] || args+=(--name "$name")
[ -z "$allow" ] || args+=(--allow "$allow")
[ "$local_access" = no ] || args+=(--no-tailscale)
case "$kind" in
    x11) scripts/install-x11.sh "${args[@]}" ;;
    kde-wayland)
        scripts/install-kde.sh "${args[@]}"
        if ! grep -q '^unattendedPassword=' "$STATE_DIR/krfb/config/krfbrc" 2>/dev/null && [ -t 0 ]; then
            say ""
            say "Choose the desktop password viewers will type (plain ASCII, first 8 characters count):"
            deploy/choppypc/set-password.sh
        fi
        say ""
        say "At this computer's screen, KDE asks once to allow remote control: choose the screen,"
        say "keep 'remember' ticked, and allow it."
        ;;
esac

say ""
scripts/check.sh || true
