#!/usr/bin/env bash
# Builds on this machine and deploys to ChoppyMini over SSH. The remote half
# is scripts/install-x11.sh, the installer for any X11 machine.
#
#   scripts/deploy.sh               test, build, upload, switch, verify
#   scripts/deploy.sh --rollback    switch back to the previous release
#   scripts/deploy.sh --undo-rename put back the names from before 0.10.0
#                                   (ChoppyMini Remote), with its last release
#
# What it changes on ChoppyMini:
#   ~/services/web/choppyremote/         source checkout and releases/
#   ~/.config/choppyremote/config.json   created once, never overwritten
#   ~/.local/share/choppyremote/         VNC password, created once
#   ~/.config/systemd/user/choppyremote-{vnc,gateway}.service
#   one Tailscale Serve HTTPS port (added; other routes are not touched)
set -euo pipefail

REMOTE=${CMR_REMOTE:-choppymini}
PORT=${CMR_PORT:-3590}
SERVICE_DIR='services/web/choppyremote'   # relative to the remote home
cd "$(dirname "$0")/.."

remote() { ssh -o BatchMode=yes "$REMOTE" "$@"; }

if [[ "${1:-}" == "--undo-rename" ]]; then
    remote "bash -s -- choppymini --undo" < scripts/rename-migrate.sh
    exit 0
fi

if [[ "${1:-}" == "--rollback" ]]; then
    remote "set -eu; cd ~/$SERVICE_DIR
        previous=\$(cat previous-release 2>/dev/null || true)
        [ -n \"\$previous\" ] && [ -d \"releases/\$previous\" ] || { echo 'no previous release recorded'; exit 1; }
        current=\$(basename \"\$(readlink current)\")
        ln -sfn \"releases/\$previous\" current
        echo \"\$current\" > previous-release
        systemctl --user restart choppyremote-gateway.service
        echo \"rolled back to \$previous (was \$current)\""
    exit 0
fi

[[ -z "$(git status --porcelain)" ]] || { echo "Commit or stash changes first: the release is named after the Git revision." >&2; exit 1; }

npm test
npm run build
version=$(cat dist/VERSION)
echo "deploying $version to $REMOTE"

# Names taken from Tailscale itself, so nothing personal lives in this repo.
this_node=$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].split(".")[0])')

# One-time move from the names before 0.10.0 (choppymini-remote-*); it does
# nothing once done. See scripts/rename-migrate.sh.
remote "bash -s -- choppymini" < scripts/rename-migrate.sh

remote "mkdir -p ~/$SERVICE_DIR/releases/'$version'"
# The source, so the service directory is a normal Git checkout of what runs.
rsync -a --delete --exclude node_modules --exclude dist --exclude test-results \
    --exclude /releases --exclude /current --exclude /previous-release \
    ./ "$REMOTE:$SERVICE_DIR/"
rsync -a --delete dist/ "$REMOTE:$SERVICE_DIR/releases/$version/"

# The same installer a new user runs on an X11 machine, here with the
# release just uploaded. It creates the configuration and password only if
# they are missing, and allows this machine on a first install.
remote "cd ~/$SERVICE_DIR && scripts/install-x11.sh --release '$version' --allow '$this_node'"

origin=$(remote "python3 -c 'import json, os; print(json.load(open(os.path.expanduser(\"~/.config/choppyremote/config.json\")))[\"publicOrigin\"])'")
echo "checking $origin from this machine"
curl -fsS --max-time 8 "$origin/healthz"; echo
echo "deployed $version: $origin/"
