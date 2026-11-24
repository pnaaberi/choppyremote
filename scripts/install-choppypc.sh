#!/usr/bin/env bash
# ChoppyPC's name for scripts/install-kde.sh, kept so existing notes and
# habits work. It also runs the one-time rename move from before 0.10.0
# (a no-op once done).
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
    --undo-rename) exec scripts/rename-migrate.sh choppypc --undo ;;
esac
scripts/rename-migrate.sh choppypc
exec scripts/install-kde.sh "$@"
