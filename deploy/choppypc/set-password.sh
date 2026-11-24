#!/bin/sh
# Sets the desktop password that ChoppyRemote asks for on ChoppyPC. Run on ChoppyPC.
#
#   deploy/choppypc/set-password.sh     ask for a new password (typed hidden, twice)
#
# The password is krfb's "unattended access" password for the ChoppyRemote
# instance only. It lives in that instance's private settings file
# (~/.local/share/choppyremote/krfb/config/krfbrc, mode 600), in krfb's
# reversible "obscured" form, as krfb itself stores it when KWallet is off.
# VNC authentication uses the first 8 characters only. The password is the
# second lock: the gateway's Tailscale account and device allowlist is the first.
set -eu

unit='app-org.kde.krfb@choppyremote.service'
config_dir="$HOME/.local/share/choppyremote/krfb/config"
config="$config_dir/krfbrc"
umask 077

printf 'New desktop password (first 8 characters count): ' >&2
stty -echo; read -r password; stty echo; printf '\n' >&2
printf 'Repeat: ' >&2
stty -echo; read -r repeat; stty echo; printf '\n' >&2
[ "$password" = "$repeat" ] || { echo "The two entries differ. Nothing changed." >&2; exit 1; }
[ "${#password}" -ge 6 ] || { echo "Use at least 6 characters. Nothing changed." >&2; exit 1; }
# krfb compares the password as UTF-8 bytes, noVNC sends one byte per character,
# so only plain ASCII works the same on both ends.
printf '%s' "$password" | LC_ALL=C grep -q '[^ -~]' && { echo "Use plain ASCII characters only (no å, ä, ö). Nothing changed." >&2; exit 1; }

# krfb writes its passwords back to this file when it exits, so stop it first.
# This drops current viewers but does not touch the desktop session.
was_active=no
if systemctl --user is-active --quiet "$unit"; then
    was_active=yes
    systemctl --user stop "$unit"
fi

mkdir -p "$config_dir"
# The password travels on stdin, never on a command line.
printf '%s' "$password" | python3 -c '
import re, sys
path = sys.argv[1]
password = sys.stdin.read()
# KStringHandler::obscure (KCoreAddons, src/lib/text/kstringhandler.cpp):
# every UTF-16 unit above U+0021 becomes 0x1001F minus it. Its own inverse.
obscured = "".join(c if ord(c) <= 0x21 else chr(0x1001F - ord(c)) for c in password)
try:
    text = open(path, encoding="utf-8").read()
except FileNotFoundError:
    text = ""
if "[Security]" not in text:
    text = text.rstrip("\n") + "\n\n[Security]\n"
lines = text.splitlines()
start = lines.index("[Security]")
end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("[")), len(lines))
section = [line for line in lines[start + 1:end]
           if not re.match(r"(unattendedPassword|allowUnattendedAccess|noWallet)=", line)]
section = ["noWallet=true", "allowUnattendedAccess=true", "unattendedPassword=" + obscured] + [l for l in section if l]
lines[start + 1:end] = section + [""]
open(path, "w", encoding="utf-8").write("\n".join(lines).strip("\n") + "\n")
' "$config"
chmod 600 "$config"
unset password repeat

if [ "$was_active" = yes ] || systemctl --user is-enabled --quiet "$unit" 2>/dev/null; then
    systemctl --user start "$unit"
    echo "Password set and Desktop Sharing for ChoppyRemote restarted."
else
    echo "Password set."
fi
