# ChoppyRemote on ChoppyPC

The same remote desktop, for ChoppyPC: its KDE Plasma desktop on Wayland, opened in a browser on
another tailnet device. The gateway and the page are the ones ChoppyMini uses. Only the
desktop server is different: KDE's own Desktop Sharing (krfb) instead of x11vnc, which cannot
capture a Wayland desktop.

- **Open:** https://choppypc-1.your-tailnet.ts.net:3590/ from a device on the allowlist.
- **Allowed devices** are listed in `~/.config/choppyremote/config.json` (`allowedNodes`): today the
  MacBook (`macbook`), the iPhone (`iphone`), ChoppyMini and the Steam Deck (`steamdeck`).
- **Installed by** `scripts/install-choppypc.sh`, run on ChoppyPC from this repository.
- **Both computers in one page:** the configuration lists ChoppyMini and ChoppyPC under `computers`, so
  either address starts at the computer chooser.

## How it fits together

```text
Browser on an allowed tailnet device
  → HTTPS / WSS, tailnet only         Tailscale Serve on ChoppyPC, port 3590
  → http://127.0.0.1:3590             gateway  (choppyremote-gateway.service, Node)
  → /run/user/1000/choppyremote/vnc.sock
                                      socat    ┐ app-org.kde.krfb@choppyremote.service,
  → 127.0.0.1:5900 in a private        krfb     ┘ in its own network namespace
    network namespace
  → KDE's screen-sharing portal       the logged-in Plasma session on the real monitor
```

### Why krfb runs in its own network namespace

krfb always listens on every interface (`0.0.0.0` and `[::]`) and has no setting to change that.
Its unit has `PrivateNetwork=yes`, so the only interface it can see is a private loopback that
nothing outside the unit can reach. That covers the LAN, the tailnet, and ChoppyPC's own
`127.0.0.1`. `socat` inside the same unit carries a unix socket, which only this user can open, to
that private port. The gateway uses that socket exactly as it uses x11vnc's on ChoppyMini.

The session bus, PipeWire and Wayland are unix sockets in `/run/user/1000`, so they keep working
inside the namespace. `run-krfb.sh` starts both processes and ends the unit when either one stops,
so systemd restarts them together.

### Why the unit has that name

KDE's portal identifies a program by its systemd unit name (`app-<id>@<instance>.service`). The name
`app-org.kde.krfb@choppyremote.service` tells it this is krfb, so the screen-sharing permission
is recognised and remembered. The unit is a concrete file, not a template, so Desktop Sharing
started from the menu still runs as its own `app-org.kde.krfb@<random>.service`.

Until 0.10.0 the instance was `choppypc-remote`. The portal takes the program's id from the part
before `@`, which did not change, but it may still ask once at the PC after the rename.

### krfb's private settings

The unit points `XDG_CONFIG_HOME` and `XDG_STATE_HOME` at `~/.local/share/choppyremote/krfb/`.
There, `krfbrc` turns on unattended access with the owner's password and turns off KWallet and the
LAN announcement (DNS-SD). `krfbstaterc` holds the portal's remembered permission. Desktop Sharing
started from the menu keeps using `~/.config/krfbrc`, where unattended access stays off and every
connection has to be accepted at the PC.

### The patched krfb (the host's cursor)

Unpatched krfb asks KDE's portal for the screen without a cursor mode, so the portal leaves the cursor
out. krfb then shows viewers its own placeholder cursor (a small white X), which it never moves: it
sits at the top left. Its position code also ignored any move that kept one coordinate.

`deploy/choppypc/krfb-choppypc.patch` changes three things:

- it asks for the cursor as metadata (`cursor_mode` 4): KDE sends its shape and position next to the
  picture;
- it gives that real shape (with its hotspot and transparency) and position to libvncserver, and
  marks where the cursor was and is, so viewers that have it drawn into the picture get an update;
- it keeps each new cursor bitmap the moment it arrives (KDE sends it only in the frame where the
  shape changes, and several frames can arrive between two updates), so shape changes such as the
  grab hand and back are not lost;
- it accepts a move along one axis;
- it sends updates every 16 ms instead of every 50 ms, so the picture and the host cursor reach about
  60 updates a second instead of 20. krfb then uses about 29 % of one core while a viewer is
  connected, up from about 15 %.

libvncserver then serves both kinds of viewer: those that ask for the cursor's shape get KDE's real
cursor to draw locally, the others get it drawn into the picture at its true position. That is what
the page's Host, Local and Both choices use.

`scripts/build-krfb.sh` builds KDE's krfb at exactly the installed Arch version with that patch into
`~/.local/share/choppyremote/krfb-app`. The system krfb is not changed. `run-krfb.sh` runs the
patched copy only while the packages it was built against are unchanged (`krfb-app/.built-against`);
after an Arch update it runs the system krfb until `scripts/install-choppypc.sh` rebuilds it.
Building needs `sudo pacman -S --needed extra-cmake-modules plasma-wayland-protocols kdoctools`.

The patch could go upstream to KDE, which would make this build unnecessary.

## What is where

| Path on ChoppyPC | Content |
|---|---|
| `~/.config/systemd/user/choppyremote-gateway.service` | Gateway unit |
| `~/.config/systemd/user/app-org.kde.krfb@choppyremote.service` | krfb unit (private network namespace) |
| `~/.config/choppyremote/config.json` | Gateway configuration, mode 600 |
| `~/services/web/choppyremote/` | `releases/`, `current`, `previous-release`, `run-krfb.sh` |
| `~/.local/share/choppyremote/krfb/config/krfbrc` | krfb's settings for this instance, with the password, mode 600 |
| `~/.local/share/choppyremote/krfb/state/` | krfb's state for this instance |
| `~/.local/share/choppyremote/krfb-app/` | The patched krfb build and its `.built-against` stamp |
| `~/.local/share/choppyremote/krfb-src/` | The krfb source it was built from; safe to delete |
| `/run/user/1000/choppyremote/vnc.sock` | The one way into krfb (directory mode 700) |
| Tailscale Serve, HTTPS port 3590 | Tailnet-only entry to the gateway |

## First setup

1. `sudo pacman -S --needed krfb socat extra-cmake-modules plasma-wayland-protocols kdoctools`
2. `scripts/install-choppypc.sh --allow macbook,iphone,choppymini,steamdeck` (also builds
   the patched krfb)
3. **At ChoppyPC:** KDE shows *Remote Control Requested*. Choose the monitor, allow it, and keep
   "remember" ticked. This is needed once. It is asked again only if the permission is revoked in
   System Settings, or if krfb's state file is deleted.
4. `deploy/choppypc/set-password.sh` sets the desktop password (typed hidden, twice). VNC uses its
   first 8 characters. Use plain ASCII: krfb compares the password as UTF-8 bytes and the browser sends
   one byte per character, so letters such as å, ä, ö would never match; the script refuses them.
5. Add `computers` to the configuration (see [Architecture](architecture.md#configuration)) and
   restart the gateway, if the installer did not create it with the list.

## Everyday commands

Run on ChoppyPC (from another machine, prefix with `ssh choppypc-1`):

```bash
systemctl --user status choppyremote-gateway 'app-org.kde.krfb@choppyremote'
systemctl --user stop choppyremote-gateway 'app-org.kde.krfb@choppyremote'    # turn it off
systemctl --user start choppyremote-gateway 'app-org.kde.krfb@choppyremote'   # turn it on
journalctl --user -u choppyremote-gateway -n 50
journalctl --user -u 'app-org.kde.krfb@choppyremote' -n 50
scripts/install-choppypc.sh             # update to this checkout; rebuilds krfb if Arch updated it
scripts/install-choppypc.sh --rollback  # previous release
scripts/install-choppypc.sh --undo-rename  # back to the names before 0.10.0, see operations.md
scripts/build-krfb.sh --check           # is the patched krfb current?
deploy/choppypc/set-password.sh         # change the desktop password
```

Too many wrong passwords lock a device out for a while; restarting the gateway clears every lock:
`systemctl --user restart choppyremote-gateway`.

## Removal

```bash
systemctl --user disable --now choppyremote-gateway 'app-org.kde.krfb@choppyremote'
rm ~/.config/systemd/user/choppyremote-gateway.service \
   ~/.config/systemd/user/app-org.kde.krfb@choppyremote.service
systemctl --user daemon-reload
tailscale serve --https=3590 off
rm -rf ~/services/web/choppyremote ~/.config/choppyremote ~/.local/share/choppyremote
```

`tailscale serve --https=3590 off` removes only that port; the other routes, including the Funnel on
8443, stay. The KDE screen-sharing permission can be revoked in System Settings. The packages
installed for it (krfb, socat, the build tools) can stay or be removed with pacman.

## How it differs from ChoppyMini

| | ChoppyMini | ChoppyPC |
|---|---|---|
| Desktop | Cinnamon on X11 | KDE Plasma 6 on Wayland |
| Desktop server | x11vnc, unix socket only | krfb in a private network namespace, socat to a unix socket |
| First use | Log in at the machine | Log in at the machine, and allow screen sharing once |
| Keyboard | Finnish modifier hints are added (x11vnc maps through the US layout) | No hints: KWin resolves each key symbol in the active layout |
| Clipboard | Latin-1 | UTF-8 |
| Launcher, app window | Yes, on ChoppyPC | No: open it in the browser on the other device |
| Host cursor | Drawn by x11vnc | Drawn by libvncserver from KDE's cursor metadata, with the patched krfb |
| Updates | x11vnc polls every 5 ms: 23 to 30 screen updates a second while dragging | up to about 60 a second (krfb's timer, patched from 20) |
| Load with one viewer | x11vnc 2.5 % of one core on a static screen, 11.5 % with animation | krfb about 29 % of one core while the Deck was connected and in use |
| Resolution from the viewer | Refused | Refused (krfb has no resize support) |

## Limits

- **Sleep.** A sleeping ChoppyPC cannot be woken from here.
- **After a reboot, someone must log in at ChoppyPC.** The service is part of the graphical session.
- **The permission is KDE's.** If it is revoked, or KDE asks again, someone must allow it at the PC.
  The page reports this as "The remote-desktop service is not available".
- **Visible at the PC.** Anyone at ChoppyPC sees what you do. KDE shows a screen-sharing indicator
  in the system tray while krfb is sharing. krfb's own "connection accepted" notifications do not
  appear: krfb installs their settings where KDE 6 no longer looks (also true of the system krfb).
- **KDE ending the screen stream.** After a graphics-buffer failure in KWin, the stream stopped and
  viewers saw black. `choppyremote-krfb-watch.timer` checks once a minute and restarts krfb, which
  resumes without asking thanks to the remembered permission. Its messages are in
  `journalctl --user -u choppyremote-krfb-watch`.
- **Arch updates.** After krfb, Qt or KDE Frameworks are updated, the system krfb runs (no host
  cursor, 20 updates a second) until `scripts/install-choppypc.sh` rebuilds the patched copy.
- **The lock screen.** It is not bypassed. Whether the lock screen is shown and accepts input over
  krfb is not verified yet.
