#!/usr/bin/env bash
# One-time move from the project's old names (ChoppyMini Remote, ChoppyPC
# Remote) to ChoppyRemote, and its undo. Runs on the machine it changes.
#
#   rename-migrate.sh choppymini [--undo]   ChoppyMini: x11vnc and gateway
#   rename-migrate.sh choppypc   [--undo]   ChoppyPC: krfb and gateway
#   rename-migrate.sh launcher   [--undo]   ChoppyPC: the launcher for ChoppyMini
#   rename-migrate.sh launcher-pin [--undo] ChoppyPC: the taskbar's pinned launcher
#
# scripts/deploy.sh, scripts/install-choppypc.sh and launcher/install.sh call
# it before they install, so a normal deploy performs the move once. On its
# own it only stops the old units and moves files; the calling script then
# installs and starts the new units.
#
# What it does: stops and disables the old units, keeps a copy of their unit
# files, moves every folder and file to its new name (passwords and the
# portal's permission move unread), rewrites the old names inside
# config.json, and records each step in ~/.local/share/choppyremote-rename/
# (outside the moved folders). --undo replays that record backwards, puts
# back the old units, config.json and release, and starts the old units.
# Nothing is deleted: files the new installation rebuilds (the patched krfb,
# the launcher's Firefox copy) are moved into the record folder, not removed.
set -euo pipefail

mode=${1:?usage: rename-migrate.sh choppymini|choppypc|launcher|launcher-pin [--undo]}
undo=no
[ "${2:-}" = "--undo" ] && undo=yes

record="$HOME/.local/share/choppyremote-rename/$mode"
link_back=()
moves="$record/moves"
units="$HOME/.config/systemd/user"
umask 077

case "$mode" in
    choppymini)
        old_units=(choppymini-remote-gateway.service choppymini-remote-vnc.service)
        new_units=(choppyremote-gateway.service choppyremote-vnc.service)
        service="$HOME/services/web/choppyremote"
        config="$HOME/.config/choppyremote/config.json"
        pairs=(
            "$HOME/services/web/choppymini-remote|$HOME/services/web/choppyremote"
            "$HOME/.config/choppymini-remote/config.json|$HOME/.config/choppyremote/config.json"
            "$HOME/.local/share/choppymini-remote/vnc.passwd|$HOME/.local/share/choppyremote/vnc.passwd"
            "$HOME/.local/share/choppymini-remote/initial-password.txt|$HOME/.local/share/choppyremote/initial-password.txt"
        )
        leftover_dirs=("$HOME/.config/choppymini-remote" "$HOME/.local/share/choppymini-remote")
        # ChoppyMini's filesystem rules: a moved live service keeps its old
        # path as a symlink to the new one.
        link_back=("$HOME/services/web/choppymini-remote")
        ;;
    choppypc)
        old_units=(choppypc-remote-gateway.service 'app-org.kde.krfb@choppypc-remote.service')
        new_units=(choppyremote-gateway.service 'app-org.kde.krfb@choppyremote.service')
        service="$HOME/services/web/choppyremote"
        config="$HOME/.config/choppyremote/config.json"
        pairs=(
            "$HOME/services/web/choppypc-remote|$HOME/services/web/choppyremote"
            "$HOME/.config/choppypc-remote/config.json|$HOME/.config/choppyremote/config.json"
            "$HOME/.local/share/choppypc-remote/krfb|$HOME/.local/share/choppyremote/krfb"
            # Built for its old folder (the install prefix is compiled in), so
            # install-choppypc.sh builds a new one first; the old build and its
            # source checkout are kept for --undo.
            "$HOME/.local/share/choppypc-remote/krfb-app|$record/krfb-app"
            "$HOME/.local/share/choppypc-remote/krfb-src|$record/krfb-src"
        )
        leftover_dirs=("$HOME/.config/choppypc-remote" "$HOME/.local/share/choppypc-remote")
        ;;
    launcher)
        old_units=()
        new_units=()
        service=''
        config=''
        data="${XDG_DATA_HOME:-$HOME/.local/share}"
        conf="${XDG_CONFIG_HOME:-$HOME/.config}"
        pairs=(
            "$conf/choppymini-remote/url|$conf/choppyremote/url"
            "$data/choppymini-remote/firefox-profile|$data/choppyremote/firefox-profile"
            "$data/choppymini-remote/firefox-profile-template|$data/choppyremote/firefox-profile-template"
            # A copy of Firefox named after the launcher; the launcher makes a
            # new one under its new name.
            "$data/choppymini-remote/firefox-app|$record/firefox-app"
            # Replaced by launcher/install.sh under the new names.
            "$HOME/.local/bin/choppymini-remote|$record/bin-choppymini-remote"
            "$data/applications/choppymini-remote.desktop|$record/choppymini-remote.desktop"
            "$data/icons/hicolor/scalable/apps/choppymini-remote.svg|$record/choppymini-remote.svg"
        )
        leftover_dirs=("$conf/choppymini-remote" "$data/choppymini-remote")
        ;;
    launcher-pin)
        # The taskbar (Plasma's task manager) pins launchers by desktop file
        # name. Rewritten through Plasma's own scripting, never by editing its
        # configuration file under the running shell.
        from=applications:choppymini-remote.desktop
        to=applications:choppyremote.desktop
        [ $undo = no ] || { from=applications:choppyremote.desktop; to=applications:choppymini-remote.desktop; }
        qdbus=$(command -v qdbus6 || command -v qdbus || true)
        [ -n "$qdbus" ] || { echo "rename: no qdbus; re-pin ChoppyRemote on the taskbar by hand"; exit 0; }
        script="var n = 0;
panels().forEach(function (panel) { panel.widgets().forEach(function (widget) {
    // org.kde.plasma.taskmanager and the icon-only org.kde.plasma.icontasks
    if (widget.type !== 'org.kde.plasma.taskmanager' && widget.type !== 'org.kde.plasma.icontasks') return;
    widget.currentConfigGroup = ['General'];
    var list = String(widget.readConfig('launchers', '')).split(',');
    var i = list.indexOf('$from');
    if (i < 0) return;
    list[i] = '$to'; n++;
    widget.writeConfig('launchers', list);
    widget.reloadConfig();
}); });
print('pinned launchers changed: ' + n);"
        "$qdbus" org.kde.plasmashell /PlasmaShell org.kde.PlasmaShell.evaluateScript "$script" \
            || echo "rename: Plasma did not answer; re-pin ChoppyRemote on the taskbar by hand"
        exit 0
        ;;
    *) echo "unknown mode $mode" >&2; exit 2 ;;
esac

say() { echo "rename ($mode): $*"; }

# Moves one path to its new place and writes the move down.
move() {
    local from=$1 to=$2
    [ -e "$from" ] || [ -L "$from" ] || return 0
    if [ -e "$to" ] || [ -L "$to" ]; then
        echo "rename ($mode): both $from and $to exist; resolve that by hand" >&2
        exit 1
    fi
    mkdir -p "$(dirname "$to")"
    mv "$from" "$to"
    printf '%s|%s\n' "$from" "$to" >> "$moves"
    say "moved $from -> $to"
}

# The old names inside config.json: the socket path and the unit names that
# the page shows in its troubleshooting hints.
rewrite_config() {
    [ -f "$config" ] || return 0
    python3 - "$config" <<'PY'
import json, os, sys
path = sys.argv[1]
names = [
    ("app-org.kde.krfb@choppypc-remote", "app-org.kde.krfb@choppyremote"),
    ("choppypc-remote-gateway", "choppyremote-gateway"),
    ("choppymini-remote-gateway", "choppyremote-gateway"),
    ("choppymini-remote-vnc", "choppyremote-vnc"),
    ("/choppypc-remote/", "/choppyremote/"),
    ("/choppymini-remote/", "/choppyremote/"),
]
def rename(value):
    for old, new in names:
        value = value.replace(old, new)
    return value
with open(path) as file:
    config = json.load(file)
if "vncSocket" in config:
    config["vncSocket"] = rename(config["vncSocket"])
machine = config.get("machine") or {}
for key in ("gatewayUnit", "vncUnit"):
    if isinstance(machine.get(key), str):
        machine[key] = rename(machine[key])
tmp = path + ".new"
with open(tmp, "w") as file:
    json.dump(config, file, indent=2)
    file.write("\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
    say "renamed the socket and unit names in $config"
}

stop_units() {
    local unit
    for unit in "$@"; do
        systemctl --user disable --now --quiet "$unit" 2>/dev/null || true
    done
}

if [ $undo = no ]; then
    old_present=no
    for pair in "${pairs[@]}"; do
        # An old path that is already the compatibility symlink is done.
        if [ -L "${pair%%|*}" ] && [ "$(readlink -f "${pair%%|*}")" = "$(readlink -f "${pair#*|}")" ]; then continue; fi
        if [ -e "${pair%%|*}" ]; then old_present=yes; fi
    done
    for unit in "${old_units[@]}"; do
        if [ -f "$units/$unit" ]; then old_present=yes; fi
    done
    if [ $old_present = no ]; then
        exit 0  # nothing under the old names: a fresh install or already moved
    fi
    if [ -f "$moves" ]; then
        echo "rename ($mode): $moves exists but old names are still there; check it, or run --undo first" >&2
        exit 1
    fi
    # A running app window still uses its Firefox profile.
    if [ "$mode" = launcher ] && pgrep -f -- "--profile $data/choppymini-remote/firefox-profile" >/dev/null; then
        echo "rename ($mode): close the ChoppyMini Remote app window first; it uses the profile that moves" >&2
        exit 1
    fi
    mkdir -p "$record/units"
    : > "$moves"
    say "moving to the new names; record in $record"

    old_service=${pairs[0]%%|*}
    if [ -n "$service" ] && [ -d "$old_service" ]; then
        basename "$(readlink "$old_service/current" 2>/dev/null)" > "$record/release" 2>/dev/null || true
        cp -p "$old_service/previous-release" "$record/previous-release" 2>/dev/null || true
    fi
    # Stop first, so nothing is running from or writing into a folder that moves.
    stop_units "${old_units[@]}"
    for unit in "${old_units[@]}"; do
        if [ -f "$units/$unit" ]; then
            mv "$units/$unit" "$record/units/$unit"
            say "kept the old unit $unit in $record/units"
        fi
    done
    [ ${#old_units[@]} -eq 0 ] || systemctl --user daemon-reload

    for pair in "${pairs[@]}"; do move "${pair%%|*}" "${pair#*|}"; done
    for pair in "${pairs[@]}"; do
        from=${pair%%|*}
        for link in "${link_back[@]}"; do
            if [ "$link" = "$from" ] && [ -d "${pair#*|}" ]; then
                ln -s "$(basename "${pair#*|}")" "$from"
                printf '%s\n' "$from" >> "$record/links"
                say "left $from as a symlink to the new folder"
            fi
        done
    done
    for dir in "${leftover_dirs[@]}"; do
        [ ! -d "$dir" ] || rmdir "$dir" 2>/dev/null || say "left $dir: it still holds files that were not part of the move"
    done
    if [ -n "$config" ] && [ -f "$config" ]; then
        cp -p "$config" "$record/config.json"
        rewrite_config
    fi
    say "done; the installer now sets up and starts ${new_units[*]:-the launcher}"
    exit 0
fi

# --undo
[ -f "$moves" ] || { echo "rename ($mode): nothing recorded in $moves" >&2; exit 1; }
say "putting back the old names from $record"
stop_units "${new_units[@]}"
for unit in "${new_units[@]}"; do
    rm -f "$units/$unit"
done

# The compatibility symlinks go first: the folders move back to those paths.
if [ -f "$record/links" ]; then
    while read -r link; do
        [ ! -L "$link" ] || rm "$link"
    done < "$record/links"
fi
# config.json goes back as it was before the move (it is moved back below).
if [ -n "$config" ] && [ -f "$record/config.json" ] && [ -f "$config" ]; then
    cp -p "$record/config.json" "$config"
fi
tac "$moves" | while IFS='|' read -r from to; do
    [ -n "$from" ] || continue
    if [ -e "$from" ] || [ -L "$from" ]; then
        echo "rename ($mode): $from exists again; not moving $to back over it" >&2
        exit 1
    fi
    mkdir -p "$(dirname "$from")"
    chmod 700 "$(dirname "$from")" 2>/dev/null || true
    mv "$to" "$from"
    say "moved $to -> $from"
done

old_service=${pairs[0]%%|*}
if [ -n "$service" ] && [ -s "$record/release" ] && [ -d "$old_service/releases/$(cat "$record/release")" ]; then
    ln -sfn "releases/$(cat "$record/release")" "$old_service/current"
    [ ! -f "$record/previous-release" ] || cp -p "$record/previous-release" "$old_service/previous-release"
    say "release back to $(cat "$record/release")"
fi
for unit in "${old_units[@]}"; do
    [ ! -f "$record/units/$unit" ] || install -m 644 "$record/units/$unit" "$units/$unit"
done
if [ ${#old_units[@]} -gt 0 ]; then
    systemctl --user daemon-reload
    systemctl --user enable --now "${old_units[@]}"
fi
mv "$record" "$record.undone-$(date +%Y%m%d-%H%M%S)"
say "undone; old units running: ${old_units[*]:-none}"
