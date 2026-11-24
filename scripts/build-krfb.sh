#!/usr/bin/env bash
# Builds the krfb that ChoppyRemote runs on ChoppyPC: KDE's own krfb, at exactly the
# version Arch has installed, with deploy/choppypc/krfb-choppypc.patch.
#
#   scripts/build-krfb.sh          build if the installed copy is missing or stale
#   scripts/build-krfb.sh --force  build again regardless
#   scripts/build-krfb.sh --check  exit 0 if the installed copy is current, 1 if not
#
# Why: krfb asks KDE's screen-sharing portal for the screen without a cursor
# mode, so the cursor is left out of the stream and viewers that want the
# desktop's own cursor see none. The patch asks for it to be drawn in.
#
# The result goes to ~/.local/share/choppyremote/krfb-app; the system krfb
# is not touched. A stamp records the versions it was built against: krfb,
# Qt, KDE Frameworks pieces it links, libvncserver, and the patch. When any of
# them changes (an Arch update), the copy is stale and is rebuilt.
#
# Needs: pacman -S --needed extra-cmake-modules plasma-wayland-protocols kdoctools
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
patch="$root/deploy/choppypc/krfb-choppypc.patch"
data="$HOME/.local/share/choppyremote"
src="$data/krfb-src"
build="$data/krfb-build"
prefix="$data/krfb-app"
stamp_file="$prefix/.built-against"

stamp() {
    pacman -Q krfb qt6-base qt6-wayland kpipewire kwayland libvncserver kcoreaddons kwallet 2>/dev/null
    sha256sum "$patch" | cut -d' ' -f1
}

current() {
    [ -x "$prefix/bin/krfb" ] && [ "$(cat "$stamp_file" 2>/dev/null)" = "$(stamp)" ]
}

case "${1:-}" in
    --check) current; exit ;;
    --force) ;;
    '') if current; then echo "patched krfb is current"; exit 0; fi ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
esac

for tool in cmake make g++; do
    command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
[ -d /usr/share/ECM ] || { echo "missing extra-cmake-modules: sudo pacman -S --needed extra-cmake-modules plasma-wayland-protocols kdoctools" >&2; exit 1; }

version=$(pacman -Q krfb | awk '{print $2}' | cut -d- -f1)
echo "building krfb $version with the embedded-cursor patch"

rm -rf "$src" "$build"
git clone -q --depth 1 --branch "v$version" https://invent.kde.org/network/krfb.git "$src"
git -C "$src" apply "$patch"

# Built for its final place (the binary finds its libraries there), installed
# into a staging directory first, then swapped in whole, so a running krfb
# never sees half of it.
staging="$data/krfb-staging"
cmake -S "$src" -B "$build" -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DBUILD_TESTING=OFF -DKDE_INSTALL_USE_QT_SYS_PATHS=OFF >/dev/null
cmake --build "$build" -j"$(nproc)" >/dev/null
rm -rf "$staging"
DESTDIR="$staging" cmake --install "$build" >/dev/null
stamp > "$staging$prefix/.built-against"

rm -rf "$prefix.old"
[ -d "$prefix" ] && mv "$prefix" "$prefix.old"
mv "$staging$prefix" "$prefix"
rm -rf "$prefix.old" "$build" "$staging"
echo "installed patched krfb $version in $prefix"
