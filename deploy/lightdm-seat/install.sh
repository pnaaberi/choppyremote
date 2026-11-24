#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd -- "$(dirname -- "$0")"
[[ $EUID == 0 && $(hostname -s) == choppymini && $(id -u choppymini) == 1000 ]] || {
    echo 'Run with sudo on ChoppyMini.' >&2; exit 2;
}
mode=${1:-install}
[[ $mode == install || $mode == rollback ]] || exit 2
units=/etc/systemd/system
hook=/usr/local/libexec/choppyremote-seat
conf=/etc/lightdm/lightdm.conf.d/90-choppyremote-seat.conf
tmpfiles=/etc/tmpfiles.d/choppyremote-seat.conf
# The owner reads and atomically updates their own gateway configuration.
gateway() { runuser -u choppymini -- python3 - "$1" < configure-gateway.py; }
paths=("$hook" "$units/choppyremote-greeter.socket" "$units/choppyremote-greeter@.service" "$tmpfiles" "$conf")
src=(choppyremote-seat choppyremote-greeter.socket choppyremote-greeter@.service choppyremote-seat.conf lightdm.conf)
for i in "${!paths[@]}"; do
    if [[ -e ${paths[i]} || -L ${paths[i]} ]]; then
        cmp -s "${src[i]}" "${paths[i]}" || { echo "Existing file differs: ${paths[i]}" >&2; exit 1; }
    fi
done
if [[ $mode == rollback ]]; then
    gateway disable
    if [[ -x $hook ]]; then DISPLAY=:0 "$hook" desktop; fi
    for file in "${paths[@]}"; do if [[ -f $file ]]; then unlink "$file"; fi; done
    systemctl daemon-reload
    echo 'Desktop-only configuration restored. The running gateway can continue through the desktop socket link until next boot.'
    exit
fi
if lightdm --show-config | grep -E '(greeter-setup|session-setup|display-stopped)-script=' | grep -vF "$hook " >&2; then
    echo 'An existing LightDM hook needs integration before installation.' >&2
    exit 1
fi
[[ -S /tmp/.X11-unix/X0 && -f /run/lightdm/root/:0 ]]
runuser -u choppymini -- test -r /home/choppymini/.local/share/choppyremote/vnc.passwd
[[ $(runuser -u choppymini -- stat -Lc %s /home/choppymini/.local/share/choppyremote/vnc.passwd) == 8 ]]
systemd-analyze verify "$PWD/choppyremote-greeter.socket" "$PWD/choppyremote-greeter@.service"
install -Dm755 choppyremote-seat "$hook"
install -m644 choppyremote-greeter.socket choppyremote-greeter@.service "$units/"
install -m644 choppyremote-seat.conf "$tmpfiles"
systemd-tmpfiles --create "$tmpfiles"
systemctl daemon-reload
gateway enable
install -m644 lightdm.conf "$conf"
echo 'Installed for next boot. Current desktop and VNC connections are still running.'
