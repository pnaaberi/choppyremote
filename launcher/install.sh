#!/bin/sh
# Installs the ChoppyPC launcher for the current user.
#   launcher/install.sh https://HOST.TAILNET.ts.net:3590
#   launcher/install.sh --remove
#   launcher/install.sh --undo-rename   back to the launcher before 0.10.0
set -eu
here=$(cd "$(dirname "$0")" && pwd)
bin="$HOME/.local/bin/choppyremote"
desktop="$HOME/.local/share/applications/choppyremote.desktop"
broadcast_desktop="$HOME/.local/share/applications/choppyremote-broadcast.desktop"
icon="$HOME/.local/share/icons/hicolor/scalable/apps/choppyremote.svg"
config="${XDG_CONFIG_HOME:-$HOME/.config}/choppyremote"
data="${XDG_DATA_HOME:-$HOME/.local/share}/choppyremote"

migrate="$here/../scripts/rename-migrate.sh"

if [ "${1:-}" = "--undo-rename" ]; then
    "$migrate" launcher-pin --undo
    rm -f "$bin" "$desktop" "$broadcast_desktop" "$icon"
    "$migrate" launcher --undo
    update-desktop-database "$(dirname "$desktop")" 2>/dev/null || true
    exit 0
fi

if [ "${1:-}" = "--remove" ]; then
    rm -f "$bin" "$desktop" "$broadcast_desktop" "$icon" "$config/url"
    rmdir "$config" 2>/dev/null || true
    # The app window's own Firefox profile and its template.
    rm -rf "$data/firefox-profile" "$data/firefox-profile-template" "$data/firefox-app"
    rmdir "$data" 2>/dev/null || true
    update-desktop-database "$(dirname "$desktop")" 2>/dev/null || true
    echo "Launcher removed."
    exit 0
fi

url=${1:?usage: install.sh https://HOST.TAILNET.ts.net:PORT}
case "$url" in https://*) ;; *) echo "The address must start with https://" >&2; exit 1 ;; esac
# One-time move from the launcher before 0.10.0 (choppymini-remote): keeps
# its address and the app window's Firefox profile. Nothing once done.
migrated=no
[ ! -e "$HOME/.local/bin/choppymini-remote" ] || migrated=yes
"$migrate" launcher
mkdir -p "$(dirname "$bin")" "$(dirname "$desktop")" "$(dirname "$icon")" "$config"
install -m 755 "$here/choppyremote" "$bin"
# The installed entry names the launcher by its full path, so it works even
# where ~/.local/bin is not on the PATH of whatever starts it (Firefox handing
# over a choppyremote: link, for example).
sed "s|^Exec=choppyremote|Exec=$bin|" "$here/choppyremote.desktop" > "$desktop"
chmod 644 "$desktop"
sed "s|^Exec=choppyremote|Exec=$bin|" "$here/choppyremote-broadcast.desktop" > "$broadcast_desktop"
chmod 644 "$broadcast_desktop"
install -m 644 "$here/../web/public/favicon.svg" "$icon"
printf '%s\n' "${url%/}" > "$config/url"
# Settings for the app window's dedicated Firefox profile.
mkdir -p "$data/firefox-profile-template/chrome"
install -m 644 "$here/firefox-profile/user.js" "$data/firefox-profile-template/user.js"
install -m 644 "$here/firefox-profile/chrome/userChrome.css" "$data/firefox-profile-template/chrome/userChrome.css"
update-desktop-database "$(dirname "$desktop")" 2>/dev/null || true
# KDE reads menu entries from its own cache; refresh it so the taskbar shows changes now.
kbuildsycoca6 >/dev/null 2>&1 || true
# Lets the page's "Open in separate window" start this launcher.
xdg-mime default choppyremote.desktop x-scheme-handler/choppyremote 2>/dev/null || true
# A taskbar pin of the old entry now points at the new one.
[ $migrated = no ] || "$migrate" launcher-pin
echo "Installed. Start it from the application menu or run: choppyremote"
