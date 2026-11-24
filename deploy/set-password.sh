#!/bin/sh
# Sets the VNC password that ChoppyRemote asks for on ChoppyMini. Run on ChoppyMini.
#
#   set-password.sh              ask for a new password (typed hidden, twice)
#   set-password.sh --generate   make a random one and save a readable copy in
#                                initial-password.txt (mode 600) for the owner
#
# VNC authentication uses the first 8 characters only. The password is the
# second lock: the gateway's Tailscale account and device allowlist is the first.
set -eu

state_dir="$HOME/.local/share/choppyremote"
password_file="$state_dir/vnc.passwd"
readable_copy="$state_dir/initial-password.txt"
umask 077
mkdir -p "$state_dir"

if [ "${1:-}" = "--generate" ]; then
    # 8 characters from 55 unambiguous symbols: about 46 bits.
    password=$(python3 -c "import secrets; print(''.join(secrets.choice('abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789') for _ in range(8)))")
    printf '%s\n' "$password" > "$readable_copy"
    echo "A new password was generated. Read it with: cat $readable_copy"
    echo "Delete that file once the password is in your password manager."
else
    printf 'New desktop password (first 8 characters count): ' >&2
    stty -echo; read -r password; stty echo; printf '\n' >&2
    printf 'Repeat: ' >&2
    stty -echo; read -r repeat; stty echo; printf '\n' >&2
    [ "$password" = "$repeat" ] || { echo "The two entries differ. Nothing changed." >&2; exit 1; }
    [ "${#password}" -ge 6 ] || { echo "Use at least 6 characters. Nothing changed." >&2; exit 1; }
    rm -f "$readable_copy"
fi

x11vnc -storepasswd "$password" "$password_file" >/dev/null 2>&1
chmod 600 "$password_file"
unset password repeat

# x11vnc reads the file at start, so restart it. This drops current viewers
# but does not touch the desktop session.
if systemctl --user is-enabled --quiet choppyremote-vnc.service 2>/dev/null; then
    systemctl --user restart choppyremote-vnc.service
    echo "Password set and the desktop service restarted."
else
    echo "Password set."
fi
