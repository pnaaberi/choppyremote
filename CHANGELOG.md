# Changelog

## Unreleased

- **Broadcast quality:** VP9 is preferred (a still chart costs about an eighth of VP8's bandwidth at the
  same quality and full resolution), the sender keeps resolution and drops frame rate when bandwidth is
  short, and the viewer list shows each viewer's codec, picture size and bitrate.

- **Broadcast** (`docs/broadcast.md`): show a screen or window, and your microphone, to people outside
  the tailnet through a read-only watch link that opens full screen in any browser. Started, stopped
  and controlled from the new Broadcast button: change screen, microphone on/off with a level meter,
  copy or replace the link, stop new viewers, remove viewers. A separate relay process
  (`choppyremote-stream.service`, `scripts/install-broadcast.sh`) turns Tailscale Funnel on for port
  10000 only while a broadcast runs; it has no path to the desktop. Media goes straight from the
  owner's browser to each viewer over WebRTC.

- **Tailscale is no longer required.** `scripts/install.sh --no-tailscale` installs with local access
  (`"access": "local"`): the gateway answers only at `http://localhost:3590`, on the computer itself or
  through an SSH tunnel (`ssh -N -L 3590:127.0.0.1:3590 you@the-computer`). It refuses any other host
  name, any peer that is not loopback and any request relayed by a proxy, and it cannot be combined
  with the Tailscale allowlists. `check.sh` and `uninstall.sh` work without Tailscale installed.
  Existing installations are unchanged: Tailscale access remains the default.
- License: MIT (`LICENSE`). The krfb patch stays GPL-2.0-or-later, as krfb is.
- `AGENTS.md`: instructions for an agent setting ChoppyRemote up for a new person, with or without
  Tailscale.

## 0.12.1 — 16 November 2026

- ChoppyPC: a watchdog (`choppyremote-krfb-watch.timer`, once a minute) restarts krfb when KDE has
  ended its screen stream, which left viewers with a black screen until krfb was restarted by hand. It
  waits while no permission is remembered and does not restart more than once in 10 minutes.

## 0.12.0 — 15 November 2026

- Phones and tablets: a **Keyboard** button (touch devices only) opens the device's own keyboard;
  characters, Backspace and Return go to the remote computer. Autocorrect and capitalisation are off.
- iPhone: Safari no longer zooms or scrolls the page over the desktop, shows no text magnifier or menu
  on a long press, and its own pinch events no longer reach the touch handling. No double-tap zoom,
  no rubber-band scrolling.

## 0.11.1 — 15 November 2026

- ChoppyPC: krfb now saves KDE's "remember" answer for remote control as soon as it is given. It used
  to be saved only on a clean exit, which a service stop is not, so every krfb restart showed the
  permission dialog at the computer again and viewers saw a black screen until someone allowed it.

## 0.11.0 — 15 November 2026

- Installing on any computer: `scripts/install.sh` checks what is needed (Tailscale, Serve permission,
  Node, the desktop and its packages) and says what to run, detects the desktop (X11 → x11vnc, KDE
  Plasma on Wayland → krfb), asks for a name and which of your devices may connect, installs, and
  checks the result. It never uses sudo.
- `scripts/check.sh` says in plain words whether this computer's ChoppyRemote works and what to do.
- `scripts/uninstall.sh` removes the services and the published port (`--purge` also the settings and
  password; `--dry-run` shows what it would do).
- `scripts/install-x11.sh` and `scripts/install-kde.sh` are the installers for each desktop;
  `scripts/deploy.sh` now runs `install-x11.sh` on ChoppyMini, and `scripts/install-choppypc.sh` runs
  `install-kde.sh`.
- Services are described without machine names; the installed units use this machine's Node, display
  and X authority. The documentation is copied next to the service.
- The launcher's description and messages no longer name ChoppyMini.

## 0.10.2 — 15 November 2026

- No tooltips on Fit, 1:1 and 2×: their labels say enough.

## 0.10.1 — 15 November 2026

- 1:1 pans under the pointer like zoom, for mouse and touch, with the same empty margin around the
  desktop's edges and corners.

## 0.10.0 — 15 November 2026

- The project is now **ChoppyRemote**, for both computers. The page title, the menu entry and the
  documentation use the new name; the toolbar shows which computer you are on.
- Units, folders and the launcher are renamed (`choppyremote-gateway`, `choppyremote-vnc`,
  `app-org.kde.krfb@choppyremote`, `~/services/web/choppyremote`, `~/.config/choppyremote`,
  `~/.local/share/choppyremote`, the `choppyremote` command and `choppyremote:` link). The first
  deploy moves each machine over once and can be undone; see
  [Operations](docs/operations.md#the-rename-to-choppyremote-0100).
- Display settings carry over from the old storage key, and saved passwords keep matching. The page
  still recognises a computer on an older release in the chooser.

## 0.9.2 — 15 November 2026

- Zoomed with touch: lifting the finger and touching again no longer flickers the view toward where
  the finger landed. In touchpad mode the view follows the remote pointer only; a mouse still pans
  where it points.

## 0.9.1 — 15 November 2026

- ChoppyPC: the host cursor and the picture update about 60 times a second instead of 20 (krfb's
  update timer, 16 ms instead of 50). krfb uses about 29 % of one core with a viewer, up from 15 %.
- ChoppyPC: cursor shape changes are no longer lost (for example the grab hand, and back to the
  arrow). The patch keeps each new cursor bitmap when its frame arrives.

## 0.9.0 — 15 November 2026

- A **Cursor** button in the toolbar: Host cursor, Local cursor or Both, applied at once and
  remembered. Replaces the "Show the desktop's own cursor" setting (on becomes Host).
- ChoppyPC: the krfb patch now asks KDE for the cursor as metadata and hands its real shape and
  position to libvncserver, instead of having KDE draw it into the picture. This removes the stray
  white cursor at the top left (krfb's placeholder, which never moved), lets the Local choice use
  KDE's real cursor shape, and fixes krfb ignoring moves along one axis.

## 0.8.1 — 15 November 2026

- ChoppyPC: "Show the desktop's own cursor" now shows KDE's real cursor. krfb is rebuilt locally with
  a one-line patch that asks KDE's portal to draw the cursor into the stream; unpatched krfb asks for
  none, so the cursor was missing. The system krfb is untouched. The patched copy runs only while the
  packages it was built against are unchanged; the installer rebuilds it after an Arch update.

## 0.8.0 — 15 November 2026

- Settings → "Show the desktop's own cursor": the page stops asking for the cursor's shape, so the
  remote computer draws its real cursor into the picture at its true position. Applies at once,
  remembered. Off (the default) keeps the instant local copy.

## 0.7.0 — 15 November 2026

- Pinch zooms the view, live, from Fit up to 4×, keeping the pointer in view; pinching back returns to
  Fit. The level is remembered; the 2× button jumps to 2×. Pinch no longer sends Ctrl+wheel to the
  remote program.
- Touchpad mode: tap, then touch again and move drags with the button held, pressed as the finger
  starts moving, so drags work in programs that treat a long still press as something else (Pegline's
  hold-to-annotate). Two taps double-click. A single tap now clicks after 250 ms.
- One-finger strokes count from where the finger came down; the first 50 page pixels, which noVNC
  needs to recognise a drag, are no longer lost.

## 0.6.0 — 15 November 2026

- Touch works like a touchpad: one finger moves the pointer from where it is instead of jumping to
  the finger, tap clicks at the pointer, two fingers right-click or scroll, press and hold to drag.
  On by default; Settings → "Touch works like a touchpad" brings back noVNC's direct touch.

## 0.5.2 — 15 November 2026

- 2× zoom: the desktop's edges and corners are shown in full with an empty margin around them, and
  the last tenth of the window toward each edge already shows that edge, so the pointer does not
  have to touch the window's edge.

## 0.5.1 — 15 November 2026

- On narrow screens such as a phone, the computer menu stays in the toolbar, shortened to the
  computer's name.

## 0.5.0 — 15 November 2026

- Computer chooser: opening ChoppyMini's or ChoppyPC's address starts at "Choose a computer", which
  shows each computer's state for this device (ready, desktop not available, not allowed, offline,
  locked out). Connect here, or Open the other computer, whose page connects at once. The same list
  opens from the computer's name in the toolbar. Configured with `computers` in the gateway settings.
- ChoppyMini now also accepts the MacBook, iPhone and Steam Deck.
- Each gateway lets the other computer's page read its `/healthz` and `/api/status` (CORS for that
  exact origin only); the page's `connect-src` names the peer.
- The localhost test identity goes through the allowlists like a real one.

## 0.4.2 — 15 November 2026

- **2×** button next to Fit and 1:1: twice the Fit size, panned by the pointer, so the whole desktop
  stays reachable on a small screen. The pointer stays accurate; it is tested at the corners and the
  centre in Chromium and Firefox.

## 0.4.1 — 15 November 2026

- Wrong-password lockout, like fail2ban: 5 wrong desktop passwords from one Tailscale device within
  15 minutes lock that device out for 15 minutes, doubling with each further lock up to 24 hours. A
  correct password clears the count. The gateway reads each login's result from the connection as it
  passes through; the page explains the lockout instead of offering the password form. Applies to
  ChoppyMini and ChoppyPC. Settings: `lockout` in the gateway configuration.
- Fix (ChoppyPC): `set-password.sh` stored the password with the wrong scrambling constant, so krfb
  rejected the right password. It now also refuses non-ASCII passwords, which krfb and the browser
  encode differently.
- The ChoppyPC installer restarts krfb only when krfb's own files change.

## 0.4.0 — 15 November 2026

- ChoppyPC Remote: the same gateway and page in front of ChoppyPC's own KDE Plasma desktop on
  Wayland, for the MacBook, iPhone, ChoppyMini and Steam Deck. The desktop server is KDE's krfb,
  confined to a private network namespace because it always listens on every interface. socat
  carries a unix socket to it, so the gateway is unchanged. Installed with
  `scripts/install-choppypc.sh`; see `docs/choppypc.md`.
- The gateway configuration names the machine (`machine`), its desktop server (`engine`: `x11vnc` or
  `krfb`) and whether the ChoppyPC launcher exists (`launcher`). The page takes its name, help
  commands, keyboard handling and clipboard notes from these. Defaults keep ChoppyMini as it was.
- With krfb, no Finnish modifier hints are added (KWin resolves key symbols itself) and clipboard
  text is not limited to Latin-1. Without a launcher, a blocked pop-up is explained instead.

## 0.3.3 — 11 November 2026

- The app window shows its own ChoppyMini Remote icon and name in KDE's taskbar instead of Firefox's.
  The launcher runs Firefox from a private copy of its start-up program named `choppymini-remote`,
  rebuilt automatically when Firefox is updated. ChoppyPC launcher only; nothing changed on ChoppyMini.

## 0.3.2 — 11 November 2026

- The first connection check tries again three times over about 6 s when ChoppyMini does not answer
  or the gateway is not listening yet, showing the attempt count, before it reports "Can't reach
  ChoppyMini" or "The remote gateway is not running". Refusals and a stopped desktop server are still
  reported at once.

## 0.3.1 — 11 November 2026

- Fix: "Open in separate window" did not start the app window from Firefox. 0.3.0 loaded the
  launcher link in a hidden frame, which Firefox blocks for custom schemes. The page now follows the
  link instead; the page and its connection stay as they are. The `frame-src` exception in the
  Content-Security-Policy is gone.
- The installed menu entry names the launcher by its full path.

## 0.3.0 — 11 November 2026

- The launcher now opens an app window with no browser tabs, toolbars or menus: Firefox with a
  dedicated profile by default, Chromium's app mode with `--chromium`, an ordinary browser window with
  `--browser`. In the Firefox app window the Alt key no longer opens Firefox's menus.
- "Open in separate window" detects when the browser blocks the pop-up or turns it into a tab, and
  then starts the app window through the launcher (a `choppymini-remote:` link). The password is no
  longer offered to a new window until it is known to be a real pop-up.
- The button is hidden in app windows.

## 0.2.1 — 10 November 2026

- x11vnc now runs with `-wait 5 -defer 5 -allinput`: about 27 screen updates a second while dragging
  instead of about 21, measured on ChoppyMini. Key mapping re-checked with the new options.
- `scripts/x11vnc-latency.py` measures response time and drag update rate for an x11vnc option set.

## 0.2.0 — 10 November 2026

- Symbols that reach the server without their modifier (typed clipboard text, dead-key characters) now
  get the modifier a Finnish keyboard would hold, so they map to the right key on ChoppyMini's
  two-layout keyboard map.
- "Type as keystrokes" uses noVNC's key symbol table and paces keys at 12 ms.
- The fallback message for "Resize remote desktop" covers a server that announces the feature and then
  refuses, which is what x11vnc does.
- Favicon redrawn on a 64-unit grid and served without identity. Web manifest and PNG icon removed.
- `scripts/x11vnc-keytest.py` checks key mapping against the real server.
- Full documentation under `docs/`.

## 0.1.0 — 10 November 2026

- First release: gateway with Tailscale account and device allowlist, Origin check, rate and session
  limits; x11vnc on a private unix socket; noVNC frontend with Fit, 1:1 and remote-resize modes,
  special keys, explicit clipboard, view-only, bounded reconnect and layer-specific failure messages;
  ChoppyPC launcher; deploy and rollback script.
