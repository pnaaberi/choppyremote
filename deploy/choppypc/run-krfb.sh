#!/bin/bash
# Runs krfb (KDE Desktop Sharing) for ChoppyRemote on ChoppyPC. Started only by
# app-org.kde.krfb@choppyremote.service, inside a private network namespace.
#
# Why a namespace: krfb always listens on 0.0.0.0 and [::] and has no setting
# to change that. Inside PrivateNetwork=yes the only interface is a private
# loopback, so its port 5900 is unreachable from the LAN, the tailnet and even
# from ChoppyPC's own loopback. socat is the single way in: it carries the
# unix socket below, which only this user can open, to that private port.
#
# The session bus, PipeWire and Wayland are unix sockets in the runtime
# directory, so they keep working inside the namespace.
#
# Either process ending ends the unit; systemd restarts both together.
set -euo pipefail

socket_dir="$XDG_RUNTIME_DIR/choppyremote"
socket="$socket_dir/vnc.sock"
[ -d "$socket_dir" ] || { echo "missing $socket_dir (RuntimeDirectory=)" >&2; exit 1; }

# The patched build (scripts/build-krfb.sh) asks KDE to draw the real cursor
# into the stream. Its plugins come first on the plugin path, so it loads its
# own PipeWire plugin, not the system one. It runs only while the packages it
# was built against are unchanged; after an Arch update the system krfb runs
# (no desktop cursor) until scripts/install-choppypc.sh rebuilds it.
krfb=/usr/bin/krfb
patched="$HOME/.local/share/choppyremote/krfb-app"
built_against=$(head -n -1 "$patched/.built-against" 2>/dev/null || true)
installed=$(pacman -Q $(printf '%s\n' "$built_against" | awk '{print $1}') 2>/dev/null || true)
if [ -x "$patched/bin/krfb" ] && [ -n "$built_against" ] && [ "$built_against" = "$installed" ]; then
    krfb="$patched/bin/krfb"
    export QT_PLUGIN_PATH="$patched/lib/plugins${QT_PLUGIN_PATH:+:$QT_PLUGIN_PATH}"
fi

/usr/bin/socat "UNIX-LISTEN:$socket,fork,mode=600,unlink-early" TCP:127.0.0.1:5900 &
"$krfb" --nodialog &
wait -n
status=$?
kill 0 2>/dev/null || true
exit "$status"
