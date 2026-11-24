# Shared by install-x11.sh, install-kde.sh, install.sh, check.sh and
# uninstall.sh. Sourced, not run. Everything runs as the desktop user; nothing
# here needs root.

SERVICE_DIR="$HOME/services/web/choppyremote"
CONFIG="$HOME/.config/choppyremote/config.json"
STATE_DIR="$HOME/.local/share/choppyremote"
UNIT_DIR="$HOME/.config/systemd/user"
PORT=${CHOPPYREMOTE_PORT:-3590}

say() { printf '%s\n' "$*"; }
warn() { printf 'note: %s\n' "$*" >&2; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

# The Node the gateway unit runs. The units name /usr/bin/node; elsewhere
# the installed unit gets this path instead.
node_major() {
    "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

# The system's Node when it is new enough (the units' default), otherwise
# the first one on PATH.
node_path() {
    local node
    if [ -x /usr/bin/node ] && [ "$(node_major /usr/bin/node)" -ge 22 ]; then
        echo /usr/bin/node
        return 0
    fi
    node=$(command -v node 2>/dev/null || true)
    [ -n "$node" ] || return 1
    echo "$node"
}

node_ok() {
    local node
    node=$(node_path) || return 1
    [ "$(node_major "$node")" -ge 22 ]
}

# A value from the user's systemd environment, which the desktop session
# fills in; it is right even when this script runs over SSH.
session_env() {
    systemctl --user show-environment 2>/dev/null | sed -n "s/^$1=//p" | head -1
}

# x11, kde-wayland, other-wayland or none.
desktop_kind() {
    local type desktop
    type=$(session_env XDG_SESSION_TYPE)
    desktop=$(session_env XDG_CURRENT_DESKTOP)
    case "$type" in
        x11) echo x11 ;;
        wayland) case ":$desktop:" in *:KDE:*) echo kde-wayland ;; *) echo other-wayland ;; esac ;;
        *) echo none ;;
    esac
}

# The command that installs packages on this system, for messages only.
package_command() {
    if command -v pacman >/dev/null; then echo "sudo pacman -S --needed"
    elif command -v apt-get >/dev/null; then echo "sudo apt install"
    elif command -v dnf >/dev/null; then echo "sudo dnf install"
    elif command -v zypper >/dev/null; then echo "sudo zypper install"
    else echo "install with your package manager:"
    fi
}

# Tailscale facts as shell assignments: TS_STATE, TS_HOST (full DNS name),
# TS_SHORT, TS_LOGIN.
tailscale_facts() {
    tailscale status --json 2>/dev/null | python3 -c '
import json, shlex, sys
try:
    status = json.load(sys.stdin)
except Exception:
    print("TS_STATE=unavailable"); sys.exit()
me = status.get("Self") or {}
host = (me.get("DNSName") or "").rstrip(".")
user = (status.get("User") or {}).get(str(me.get("UserID")), {})
for key, value in [("TS_STATE", status.get("BackendState", "")), ("TS_HOST", host),
                   ("TS_SHORT", host.split(".")[0]), ("TS_LOGIN", user.get("LoginName", ""))]:
    print("%s=%s" % (key, shlex.quote(value)))
'
}

# Writes a unit, replacing what differs on this machine, and says whether it
# changed: render_unit SOURCE NAME [sed expressions...] -> exit 0 if changed.
render_unit() {
    local source=$1 name=$2 rendered
    shift 2
    rendered=$(mktemp)
    sed "$@" "$source" > "$rendered"
    if cmp -s "$rendered" "$UNIT_DIR/$name"; then
        rm -f "$rendered"
        return 1
    fi
    mkdir -p "$UNIT_DIR"
    install -m 644 "$rendered" "$UNIT_DIR/$name"
    rm -f "$rendered"
    return 0
}

# Points current at the release, remembering the one before; prints the old one.
activate_release() {
    local version=$1 old
    old=$(basename "$(readlink "$SERVICE_DIR/current" 2>/dev/null)" 2>/dev/null || true)
    if [ "$old" != "$version" ]; then
        [ -z "$old" ] || echo "$old" > "$SERVICE_DIR/previous-release"
        ln -sfn "releases/$version" "$SERVICE_DIR/current"
    fi
    printf '%s' "$old"
}

# Keep the running release, the previous one and one more.
prune_releases() {
    local version=$1 old=$2
    ls -1t "$SERVICE_DIR/releases" | tail -n +4 | while read -r stale; do
        [ "$stale" = "$version" ] || [ "$stale" = "$old" ] || rm -rf "${SERVICE_DIR:?}/releases/$stale"
    done
}

rollback() {
    local gateway_unit=$1 previous current
    previous=$(cat "$SERVICE_DIR/previous-release" 2>/dev/null || true)
    [ -n "$previous" ] && [ -d "$SERVICE_DIR/releases/$previous" ] || fail "no previous release recorded"
    current=$(basename "$(readlink "$SERVICE_DIR/current")")
    ln -sfn "releases/$previous" "$SERVICE_DIR/current"
    echo "$current" > "$SERVICE_DIR/previous-release"
    systemctl --user restart "$gateway_unit"
    say "rolled back to $previous (was $current)"
}

wait_for_gateway() {
    local attempt
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
        curl -fsS --max-time 2 -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null && return 0
        sleep 1
    done
    return 1
}

# Adds the tailnet-only HTTPS port if it is not there. This adds one port and
# leaves every other Serve route, Funnel included, as it is. Never Funnel.
ensure_serve_port() {
    if tailscale serve status --json 2>/dev/null |
        python3 -c 'import json,sys; sys.exit(0 if sys.argv[1] in (json.load(sys.stdin).get("TCP") or {}) else 1)' "$PORT"; then
        return 0
    fi
    if ! tailscale serve --bg --https="$PORT" "http://127.0.0.1:$PORT" >/dev/null; then
        fail "Tailscale refused to serve port $PORT. Allow this user once: sudo tailscale set --operator=\$USER, and turn on HTTPS certificates in the Tailscale admin console (DNS page)."
    fi
    say "added Tailscale Serve port $PORT (tailnet only)"
}

# tailscale or local: how the installed gateway identifies callers. Without a
# configuration yet, the answer is tailscale.
config_access() {
    [ -f "$CONFIG" ] || { echo tailscale; return 0; }
    python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("access", "tailscale"))' "$CONFIG" 2>/dev/null || echo tailscale
}

# How to reach a local-access installation from another device.
tunnel_hint() {
    say "No Tailscale: the page answers only on this computer, at http://localhost:$PORT/"
    say "From another device, open an SSH tunnel to this computer and leave it running:"
    say "    ssh -N -L $PORT:127.0.0.1:$PORT $(id -un)@<this computer's address>"
    say "then open http://localhost:$PORT/ in that device's browser (the same port on both sides)."
}

# Creates the gateway configuration once: write_config NAME ENGINE ALLOW VNC_UNIT [local]
# ALLOW is a comma-separated list of Tailscale device names. With "local" as
# the fifth argument, ALLOW is unused and Tailscale is not asked anything.
write_config() {
    local name=$1 engine=$2 allow=$3 vnc_unit=$4 access=${5:-tailscale}
    mkdir -p "$(dirname "$CONFIG")"
    if [ "$access" = local ]; then
        (umask 077 && python3 -c '
import json, os, socket, sys
path, port, name, engine, vnc_unit = sys.argv[1:6]
config = {
    "access": "local",
    "listen": {"host": "127.0.0.1", "port": int(port)},
    "publicOrigin": "http://localhost:%s" % port,
    "vncSocket": "/run/user/%d/choppyremote/vnc.sock" % os.getuid(),
    "machine": {
        "name": name,
        "sshHost": socket.gethostname().split(".")[0],
        "gatewayUnit": "choppyremote-gateway",
        "vncUnit": vnc_unit,
    },
    "engine": engine,
    "launcher": False,
}
json.dump(config, open(path, "w"), indent=2)
print("created %s (no Tailscale: this computer and SSH tunnels only)" % path)
' "$CONFIG" "$PORT" "$name" "$engine" "$vnc_unit")
        return 0
    fi
    (umask 077 && tailscale status --json | python3 -c '
import json, os, sys
path, port, name, engine, allow, vnc_unit = sys.argv[1:7]
status = json.load(sys.stdin)
me = status["Self"]
host = me["DNSName"].rstrip(".")
origin = "https://%s:%s" % (host, port)
config = {
    "listen": {"host": "127.0.0.1", "port": int(port)},
    "publicOrigin": origin,
    "vncSocket": "/run/user/%d/choppyremote/vnc.sock" % os.getuid(),
    "allowedLogins": [status["User"][str(me["UserID"])]["LoginName"]],
    "allowedNodes": [node.strip().lower() for node in allow.split(",") if node.strip()],
    "machine": {
        "name": name,
        "sshHost": host.split(".")[0],
        "gatewayUnit": "choppyremote-gateway",
        "vncUnit": vnc_unit,
    },
    "engine": engine,
    "launcher": False,
    "computers": [{"name": name, "origin": origin, "node": host.split(".")[0]}],
}
json.dump(config, open(path, "w"), indent=2)
print("created %s (allowed devices: %s)" % (path, ", ".join(config["allowedNodes"])))
' "$CONFIG" "$PORT" "$name" "$engine" "$allow" "$vnc_unit")
}

# The documentation next to the service, for the units' Documentation= links
# and for whoever looks there. On a machine deployed over SSH (ChoppyMini) the
# service folder is the checkout itself.
install_docs() {
    local repo=$1
    [ "$repo" = "$SERVICE_DIR" ] && return 0
    mkdir -p "$SERVICE_DIR"
    rsync -a --delete "$repo/docs/" "$SERVICE_DIR/docs/"
    install -m 644 "$repo/README.md" "$SERVICE_DIR/README.md"
}

# The release built from this checkout; builds it when needed.
build_release() {
    if [ ! -d node_modules ]; then
        npm ci --no-audit --no-fund >&2
    fi
    npm test >/dev/null || fail "the gateway tests failed; nothing was installed"
    npm run build >/dev/null
    cat dist/VERSION
}
