# Operations

This page covers ChoppyMini. ChoppyRemote on ChoppyPC has its own commands in
[ChoppyRemote on ChoppyPC](choppypc.md#everyday-commands); the configuration settings below apply to both.

Commands run on ChoppyMini as the `choppymini` user unless a line starts on ChoppyPC. From ChoppyPC,
prefix them with `ssh choppymini`. Nothing here needs root. SSH does not depend on any of it.

## What runs

| Unit (systemd user) | Program | Listens on | Purpose |
|---|---|---|---|
| `choppyremote-vnc.service` | `/usr/bin/x11vnc` | unix socket `/run/user/1000/choppyremote/vnc.sock` (directory mode 700) | Attaches to the X session on `:0` |
| `choppyremote-gateway.service` | `node …/current/gateway.mjs` | `127.0.0.1:3590` | Serves the page, checks access, bridges the WebSocket |
| Tailscale Serve, port 3590 | `tailscaled` | the tailnet address, HTTPS | Tailnet-only entry to the gateway |

Both units are enabled and start with the user manager (lingering is on for `choppymini`).
`choppyremote-vnc` restarts itself every 15 s until a desktop session exists.
x11vnc exits with status 2 when it is stopped, so the unit has `SuccessExitStatus=2`: a normal stop
leaves it `inactive`, not `failed`. Any other exit status still marks it failed.

A unit left `failed` by an older stop (for example `choppymini-remote-vnc` from before the rename)
stays in `systemctl --user --failed` until it is cleared: `systemctl --user reset-failed <unit>`.

| Path on ChoppyMini | Content |
|---|---|
| `~/services/web/choppyremote/` | Git checkout of this repository |
| `~/services/web/choppyremote/releases/<version>/` | Built release: `gateway.mjs`, `public/`, `VERSION` |
| `~/services/web/choppyremote/current` | Symlink to the running release |
| `~/services/web/choppyremote/previous-release` | Name of the release to roll back to |
| `~/.config/choppyremote/config.json` | Gateway configuration, mode 600 |
| `~/.local/share/choppyremote/vnc.passwd` | VNC password file, mode 600 |
| `~/.config/systemd/user/choppyremote-*.service` | The two units |

On ChoppyPC:

| Path | Content |
|---|---|
| `~/.local/bin/choppyremote` | Launcher script |
| `~/.local/share/applications/choppyremote.desktop` | Menu entry; also the handler for `choppyremote:` links |
| `~/.local/share/icons/hicolor/scalable/apps/choppyremote.svg` | Icon |
| `~/.config/choppyremote/url` | The address the launcher opens |
| `~/.local/share/choppyremote/firefox-profile-template/` | Settings for the app window's Firefox profile |
| `~/.local/share/choppyremote/firefox-profile/` | That profile, created on first start; safe to delete, it is rebuilt |
| `~/.local/share/choppyremote/firefox-app/` | Firefox's start-up program copied as `choppyremote`, plus links to the installed Firefox; rebuilt by the launcher whenever Firefox is updated; safe to delete |

## Status and logs

```bash
systemctl --user status choppyremote-gateway choppyremote-vnc
curl -s http://127.0.0.1:3590/healthz
journalctl --user -u choppyremote-gateway -n 50
journalctl --user -u choppyremote-vnc -n 20
tailscale serve status | grep -A1 ':3590'
```

Gateway log lines:

| Line | Meaning |
|---|---|
| `open node=choppypc-1 active=1` | A viewer connected; `active` is the number of viewers now |
| `close node=… seconds=… to_client=… to_server=… active=…` | A viewer left; duration and bytes each way |
| `deny code=… node=… path=…` | A request was refused; see the codes below |
| `refuse code=rate-limited` / `too-many-sessions` / `vnc-unavailable` | A WebSocket was closed right after opening |
| `auth-failed node=… failures=…` | A wrong desktop password; `failures` counts them in the current 15-minute window |
| `lockout node=… seconds=…` | That device is now locked out for this long |
| `refuse code=locked-out node=… retry_after=…` | A locked-out device tried again; it never reached the desktop server |

| Deny code | Cause |
|---|---|
| `wrong-host` | The request did not use the Serve address. Local probes on the loopback port show up as this; it is harmless. |
| `no-identity` | No Tailscale login was supplied: direct loopback access, or a tagged or shared device |
| `not-loopback`, `proxied` | Without Tailscale only: the request did not come straight from this computer or an SSH tunnel (a proxy or Tailscale Serve is in front) |
| `login-not-allowed` | The Tailscale account is not in `allowedLogins` |
| `device-not-allowed` | The device is not in `allowedNodes` (its name is in the log line) |
| `tagged-device`, `identity-mismatch`, `unknown-device`, `no-tailnet-address`, `whois-failed` | The device could not be tied to the allowed account |
| `wrong-origin` | A WebSocket came from a page other than this app |

## Start, stop, restart

```bash
# turn remote access off completely
systemctl --user stop choppyremote-gateway choppyremote-vnc

# turn it on
systemctl --user start choppyremote-vnc choppyremote-gateway

# restart one part
systemctl --user restart choppyremote-gateway   # viewers reconnect by themselves within seconds
systemctl --user restart choppyremote-vnc       # same; the desktop and its programs are untouched

# keep it off across reboots / turn that back on
systemctl --user disable --now choppyremote-gateway choppyremote-vnc
systemctl --user enable --now choppyremote-vnc choppyremote-gateway
```

## Password

The first deploy generated a random password and left a readable copy in
`~/.local/share/choppyremote/initial-password.txt` (mode 600), to be read once and deleted. That
copy is gone; the password is the one you set.

Set a new one (typed hidden, twice; removes any readable copy; restarts x11vnc, which drops current
viewers until they sign in again):

```bash
ssh -t choppymini services/web/choppyremote/deploy/set-password.sh
```

Generate a new random one: add `--generate`. VNC authentication uses the first 8 characters only.

Too many wrong passwords lock a device out for a while (see [Security](security.md)). Restarting the
gateway clears every lock: `systemctl --user restart choppyremote-gateway`.

ChoppyPC has its own password: `~/projects/choppyremote/deploy/choppypc/set-password.sh` on
ChoppyPC. Use plain ASCII characters there.

## Allow another device or account

1. Open the page from the new device. The refusal page shows the device name Tailscale reports.
2. On ChoppyMini edit `~/.config/choppyremote/config.json`:

   ```json
   "allowedLogins": ["you@example.com"],
   "allowedNodes": ["choppypc-1", "macbook", "iphone", "steamdeck", "new-device-name"]
   ```

3. `systemctl --user restart choppyremote-gateway`

A request must match both lists. The gateway refuses to start on an invalid file and says why in its log.

Other settings in that file: `maxSessions` (default 3 viewers), `connectRate` (default 20 new
connections per device per 60 s), `lockout` (default `{"maxFailures": 5, "windowSeconds": 900,
"lockSeconds": 900, "maxLockSeconds": 86400}`: wrong passwords per device before a lock, and how long
locks last; restarting the gateway clears all locks), `listen` (loopback only; anything else is rejected),
`publicOrigin` (the exact address browsers use), `vncSocket`, and `computers`: every installation the
chooser offers, this one included, as `{"name", "origin", "node"}` (node is that computer's Tailscale
device name). Both computers carry the same list. Each gateway lets the pages of the other listed
origins read its `/healthz` and `/api/status`, so the chooser can show their state.

## Deploy

On ChoppyPC, in `~/projects/choppyremote`:

```bash
npm ci                                # once per checkout
npm test                              # gateway tests
npm run build && npm run test:e2e     # browser tests (Chromium and Firefox)
git commit …                          # deploy needs a clean tree
scripts/deploy.sh
```

`deploy.sh` runs the gateway tests, builds, uploads the source and the release
`0.1.0+<git revision>`, installs changed units, switches `current`, restarts the gateway, checks
`/healthz` on ChoppyMini and again through the tailnet address, and keeps the three newest releases.
It creates `config.json` and the password only if they do not exist, and adds the Serve port only if
it is missing. Open viewers reconnect by themselves after the gateway restarts.

The launcher on ChoppyPC is installed separately; re-run it after changing anything under `launcher/`:

```bash
launcher/install.sh https://choppymini.your-tailnet.ts.net:3590
```

## Roll back

```bash
scripts/deploy.sh --rollback          # on ChoppyPC
```

This points `current` at the release named in `previous-release` and restarts the gateway. Running
it again switches back. By hand on ChoppyMini:

```bash
cd ~/services/web/choppyremote && ls releases
ln -sfn releases/<version> current && systemctl --user restart choppyremote-gateway
```

Unit files are not versioned per release. To roll a unit back, check out the older commit and run
`scripts/deploy.sh` from it.

### The rename to ChoppyRemote (0.10.0)

Before 0.10.0 the project was ChoppyMini Remote and ChoppyPC Remote, with units and folders named
`choppymini-remote-*` and `choppypc-remote-*`. The first deploy of 0.10.0 moves each machine over
once, through `scripts/rename-migrate.sh`, before it installs:

| Before | Now |
|---|---|
| `choppymini-remote-gateway`, `choppymini-remote-vnc` (ChoppyMini) | `choppyremote-gateway`, `choppyremote-vnc` |
| `choppypc-remote-gateway`, `app-org.kde.krfb@choppypc-remote` (ChoppyPC) | `choppyremote-gateway`, `app-org.kde.krfb@choppyremote` |
| `~/services/web/choppymini-remote`, `~/services/web/choppypc-remote` | `~/services/web/choppyremote` |
| `~/.config/choppymini-remote`, `~/.config/choppypc-remote` | `~/.config/choppyremote` |
| `~/.local/share/choppymini-remote`, `~/.local/share/choppypc-remote` | `~/.local/share/choppyremote` |
| `/run/user/1000/choppymini-remote`, `/run/user/1000/choppypc-remote` | `/run/user/1000/choppyremote` |
| launcher `choppymini-remote` (command, menu entry, `choppymini-remote:` link) | `choppyremote` |

It stops and disables the old units, moves every file (passwords and krfb's settings unread), renames
the socket and unit names inside `config.json`, and writes down each step in
`~/.local/share/choppyremote-rename/<machine>/`, together with the old unit files and the release that
was running. On ChoppyMini, `~/services/web/choppymini-remote` stays as a symlink to the new folder
(ChoppyMini's rule for moved services). The Tailscale Serve port (3590) and the addresses do not change. Browsers keep their
display settings (the page copies them from the old storage key once) and saved passwords (the
hidden login name stays `choppymini-remote`).

To put the old names back, each with the release it ran before the move:

```bash
scripts/deploy.sh --undo-rename              # ChoppyMini, from ChoppyPC
scripts/install-choppypc.sh --undo-rename    # ChoppyPC
launcher/install.sh --undo-rename            # the launcher on ChoppyPC
```

After an undo, deploy from a checkout before 0.10.0; a deploy of 0.10.0 or later moves again.

## Remove everything

```bash
# on ChoppyMini
systemctl --user disable --now choppyremote-gateway choppyremote-vnc
rm ~/.config/systemd/user/choppyremote-{gateway,vnc}.service && systemctl --user daemon-reload
tailscale serve --https=3590 off
rm -rf ~/services/web/choppyremote ~/.config/choppyremote ~/.local/share/choppyremote

# on ChoppyPC: the launcher for ChoppyMini
launcher/install.sh --remove
```

Removing ChoppyRemote from ChoppyPC is described in [ChoppyRemote on ChoppyPC](choppypc.md#removal).

`tailscale serve --https=3590 off` removes only that port. Do not use `tailscale serve reset`: it
removes every route on the machine.

## Troubleshooting by layer

Work from the outside in. Each step either passes or names the broken layer.

| Step | Command | If it fails |
|---|---|---|
| 1. Tailscale on ChoppyPC | `tailscale status` (ChoppyPC) | Connect Tailscale. |
| 2. ChoppyMini online | `tailscale ping choppymini` (ChoppyPC) | The machine is off or offline. |
| 3. Serve and gateway | `curl -s https://choppymini.your-tailnet.ts.net:3590/healthz` (ChoppyPC) | No answer: Serve route missing, see below. HTTP 502: gateway down, step 4. |
| 4. Gateway | `systemctl --user status choppyremote-gateway` | Read the log; `configuration error:` lines say what is wrong in `config.json`. |
| 5. Desktop server | `systemctl --user status choppyremote-vnc` | Step 6. |
| 6. Desktop session | `loginctl list-sessions` shows a session with `seat0` | Nobody is logged in. Log in at the machine. |
| 7. Access | `journalctl --user -u choppyremote-gateway -n 20` | `deny` lines name the reason. |

Specific cases:

- **Serve route missing** (for example after `tailscale serve reset` by something else):
  `tailscale serve --bg --https=3590 http://127.0.0.1:3590`
- **The app window shows Firefox tabs or toolbars.** A Firefox update can rename the parts that
  `launcher/firefox-profile/chrome/userChrome.css` hides. Use `choppyremote --chromium` meanwhile
  and adjust that file; re-run `launcher/install.sh <address>` to apply it.
- **The taskbar shows the Firefox icon for the app window.** KDE names a window after its program's
  file name before its app id, so the launcher runs Firefox from `firefox-app/choppyremote`. A
  window opened before that copy existed keeps the Firefox icon: close every ChoppyRemote app window
  and start it again. If Firefox is installed somewhere other than `/usr/lib/firefox`, the launcher
  falls back to the normal program and the icon is Firefox's.
- **"Open in separate window" does nothing after its message.** The `choppyremote:` link has no
  handler: run `launcher/install.sh <address>` and check
  `xdg-mime query default x-scheme-handler/choppyremote`.
- **Wrong characters when typing symbols.** Check that the desktop's first keyboard layout is still
  Finnish (`setxkbmap -query`). `scripts/x11vnc-keytest.py` checks the mapping on the real server; see
  [Development](development.md#keyboard-check-on-the-real-server).
- **Password rejected after `set-password.sh`.** Only the first 8 characters count; re-run the script.
- **x11vnc uses too much CPU while someone is connected.** It polls the screen every 5 ms
  (`-wait 5 -defer 5 -allinput` in the unit), chosen for smoother drawing. Removing those three options
  returns to the defaults: about a quarter fewer screen updates while dragging, slightly less CPU.
- **Screen looks stale or torn.** `systemctl --user restart choppyremote-vnc`. If it recurs, add
  `-noxdamage` to the unit's command line (more CPU, fewer missed updates) and redeploy.
- **The page loads but looks old after a deploy.** Reload; `index.html` is never cached, bundles carry a
  content hash.

## Housekeeping on ChoppyMini

- The route is tailnet-only and there is no Funnel. Port 3590 is **not yet declared** in
  `~/docs/infrastructure/tailscale-serve-manifest.json`; that file was mid-edit by another writer on
  10 November 2026. The entry to add:

  ```json
  { "port": 3590, "scheme": "https", "proxy": "http://127.0.0.1:3590", "healthPath": "/healthz",
    "name": "ChoppyRemote", "serviceId": "choppyremote",
    "ownerPath": "/home/choppymini/services/web/choppyremote", "exposure": "tailnet-only",
    "authBoundary": "owner-identity+local-auth", "runtimeProfile": "host-serve", "healthAccept": [200],
    "healthMethod": "GET", "managedBy": "legacy-manual", "applyAllowed": false,
    "trustsTailscaleIdentityHeaders": true, "authProfile": "choppyremote-auth-v1" }
  ```

- Service-change ledger id for the initial build: `chg-20261110-121129-choppymini-remote-ae89fb62`.
