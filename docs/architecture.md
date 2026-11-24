# Architecture

One code base, two installations:

- **On ChoppyMini** it controls the X11 Cinnamon desktop through x11vnc.
- **On ChoppyPC** it controls the KDE Plasma desktop on Wayland through a patched krfb.

The gateway and the page are the same in both; a configuration file says which machine, which
desktop server, and which other computers the page offers.

## Components

```text
Viewer (any allowed tailnet device)       ChoppyMini                       ChoppyPC
┌──────────────────────────┐   HTTPS/WSS  ┌──────────────────────────┐     ┌──────────────────────────────┐
│ Browser                  │─────────────▶│ tailscaled Serve :3590   │     │ tailscaled Serve :3590       │
│  page (web/), noVNC      │  tailnet only│   identity headers       │     │   identity headers           │
│  chooser reads both      │──────────────┼──────────────────────────┼────▶│                              │
│  gateways' status        │              │ gateway 127.0.0.1:3590   │     │ gateway 127.0.0.1:3590       │
└──────────────────────────┘              │   │ unix socket          │     │   │ unix socket              │
                                          │   ▼                      │     │   ▼                          │
                                          │ x11vnc ─▶ X :0           │     │ socat ─▶ krfb (patched), in  │
                                          │ (Cinnamon, real monitor) │     │ a private network namespace  │
                                          └──────────────────────────┘     │   ─▶ KDE portal ─▶ KWin      │
                                                                           └──────────────────────────────┘
```

| Component | Role | Why this one |
|---|---|---|
| x11vnc 0.9.16 (ChoppyMini) | Exports the existing X11 session as VNC (RFB) | Attaches to the running session instead of creating a new one |
| krfb 26.08.3, patched (ChoppyPC) | Exports the Wayland session through KDE's screen-sharing portal | KDE's own VNC server; x11vnc cannot capture Wayland, and wayvnc needs wlroots. Patched for the cursor and update rate; see [ChoppyPC](choppypc.md#the-patched-krfb-the-hosts-cursor) |
| socat (ChoppyPC) | Carries a unix socket to krfb's port inside its private network namespace | krfb always listens on every interface; the namespace makes that port unreachable, socat is the one way in |
| Gateway | HTTP server and WebSocket-to-socket bridge with access checks, rate limit and password lockout | noVNC needs WebSocket transport, and the access rules need a place to live. One dependency (`ws`) |
| noVNC 1.7.0 | RFB protocol, decoding, drawing, scaling, pointer and key translation, touch gestures | The established browser VNC client; used through its `RFB` class, with a few documented internals |
| Frontend | State machine, toolbar, chooser, panels, clipboard, keys, touch, zoom, cursor choice | Plain ES modules and CSS, bundled by esbuild. No framework |
| Tailscale Serve | TLS, tailnet-only reachability, caller identity | The pattern every other service on these machines uses |

## Configuration

`gateway/config.mjs` validates the JSON file and refuses to start on anything that could expose the
desktop. Beyond the access settings (see [Operations](operations.md#allow-another-device-or-account)):

| Setting | Meaning | ChoppyMini | ChoppyPC |
|---|---|---|---|
| `access` | How callers are identified: `tailscale` (default), or `local` for an installation without Tailscale, reached on the computer or through an SSH tunnel at `http://localhost:3590`. `local` refuses the allowlists, `computers` and `devIdentity` | `tailscale` | `tailscale` |
| `machine` | Name shown on the page, SSH host and unit names in suggested commands | defaults | `ChoppyPC`, `choppypc-1`, `choppyremote-gateway`, `app-org.kde.krfb@choppyremote` |
| `engine` | Desktop server, which changes keyboard and clipboard handling | `x11vnc` | `krfb` |
| `launcher` | Whether the ChoppyPC launcher's `choppyremote:` link exists | `true` | `false` |
| `computers` | Every computer the chooser offers, this one included: `{name, origin, node}` | both | both |
| `lockout` | Wrong passwords per device before a lock, and lock lengths | defaults | defaults |

`gateway/static.mjs` fills the machine's name into `index.html` (`{{machine}}`) and writes these
settings, no secrets, into a `cmr-settings` meta element that `web/src/settings.js` reads.

## Request rules in the gateway

`gateway/server.mjs` handles a request in this order:

1. Method other than `GET` or `HEAD` → 405.
2. For `/healthz` and `/api/status`, if `Origin` is another listed computer's page: add
   `Access-Control-Allow-Origin` for exactly that origin (the chooser reads both computers).
3. `/healthz`, `/favicon.svg` → answered without identity.
4. Access check (`gateway/access.mjs`): Serve address, allowed login, allowed device → otherwise 403.
   With `access: local`: the exact localhost address, a loopback peer and no proxy headers → otherwise 403
   ([Security](security.md#without-tailscale-local-access)).
5. `/api/status` → JSON: version, caller identity, whether the desktop server answers and wants a
   password, and whether this device is locked out.
6. A known static file → served from memory. Anything else → 404.

A WebSocket upgrade on `/ws` passes step 4 and an exact `Origin` check (this computer's own page
only), then:

1. rate limit per device → close code 4429 with `retry-after=<seconds>`;
2. password lockout per device → close code 4423 with `retry-after=<seconds>`;
3. viewer limit → close code 4409;
4. connect to the VNC socket → on failure close code 4503;
5. bridge bytes both ways (`gateway/vnc.mjs`), pausing a side when the other has more than 1 MiB
   queued; `RfbAuthWatcher` (`gateway/lockout.mjs`) reads the handshake on the way past, without
   changing it, and reports whether the password was accepted;
6. ping every 25 s; a viewer that does not answer is dropped;
7. when the desktop server closes its side, close code 4500.

The refusals after the upgrade use close codes because a browser cannot read an HTTP status from a
failed WebSocket, and the page needs to tell these cases apart.

`/api/status` learns about the desktop server by opening the socket, reading the RFB greeting and the
offered security types, and closing. Nothing is authenticated. The result is cached for 2 s.

### Password lockout

5 wrong passwords from one Tailscale device within 15 minutes lock that device for 15 minutes,
doubling with each further lock up to 24 hours; a correct password clears it. Locks are per device and
kept in memory. The watcher follows RFB 3.7/3.8 VNC authentication only; anything else (no password,
protocol 3.3, other security types) ends the watch without a verdict.

## Connection state machine

`web/src/session.js`. Every asynchronous step carries the number of the attempt that started it and
does nothing if a newer attempt exists, so a late reply cannot revive a cancelled connection.

```text
          connect()                    password known or not needed
  idle ─────────────▶ checking ──────────────────────────────────────▶ connecting ──▶ connected
   ▲                     │  │ password needed                              │              │
   │ disconnect()        │  └────────▶ auth ── submitPassword() ───────────┘              │
   │ (from any state)    │              ▲                                                 │
   │                     │              └── password rejected (never retried) ────────────┤
   │                     ▼                                                                │ connection drops
   └──────────────── failed ◀── attempts used up ── reconnecting ◀────────────────────────┘
                        ▲            (1, 2, 4, 8, 15 s; Retry now; Cancel)
                        └── first attempt failed: unreachable, gateway down, desktop server down,
                            not authorized, rate limited, locked out, too many viewers, timeout
```

- **idle** shows the computer chooser when more than one computer is configured (see below).
- **checking** calls `/api/status` (6 s limit). When nothing answers, or Serve answers 502–504 for the
  gateway, it tries again after 1, 2 and 3 s before giving up, because a viewer waking from sleep or a
  gateway restart causes exactly that for a few seconds. A definite answer (403, desktop server down,
  locked out) is shown at once. The outcome decides the failure text: no reply means network, HTTP
  502–504 means Serve reached the computer but not the gateway, 403 means access.
- **auth** is entered before any desktop connection is opened, because the status says a password is
  needed. If a rejected password locked the device, the page shows the lockout instead of the form.
- **connecting** has a 15 s limit.
- **reconnecting** is entered only when an established connection drops. A failure on the first attempt
  goes straight to **failed** with a Retry button; the page never loops on its own in that case.

The page creates the WebSocket itself and passes it to noVNC, so it can read the gateway's close code.

## The computer chooser

`web/src/computers.js`. With more than one entry in `computers`, a plain visit starts at
**Choose a computer** instead of connecting; the same list opens from the computer's name in the
toolbar. Each row fetches that computer's `/api/status` (its own gateway, CORS for this origin), and
shows Ready, desktop not available, not allowed, offline, locked out, or "This device" for the
computer you are on. **Open** goes to the other computer's page with `#connect`, which connects at
once and then removes the marker. The launcher's app window and "Open in separate window" skip the
chooser.

## Display and input

noVNC owns scaling and pointer mapping. It observes its container, so window resizes, fullscreen,
browser zoom and display scaling all take the same path. `web/src/view.js` selects the mode, pans, and
reports what is on screen:

- Fit: `scaleViewport = true`. 1:1: `scaleViewport = false`, noVNC's container scrolls.
- Zoom (2× button or pinch, Fit up to 4×): the screen element is `--zoom-factor` times the frame and
  noVNC fits the desktop into it. The frame (`#screen-frame`, overflow hidden) is scrolled from code
  so the pointer's place in the window matches its place on the desktop; the last tenth of the window
  toward each edge shows that edge in full, with an empty margin (`--size-zoom-margin`) around the
  desktop. Panning runs in the capture phase before noVNC reads the event, so noVNC maps the pointer on
  the already panned canvas.
- The resolution in the status is read from the canvas size, which changes only when the server's
  framebuffer does. The scale is the canvas's laid-out width divided by its pixel width.
- Resize remote desktop sets `resizeSession = true` only after noVNC has seen the server announce the
  ExtendedDesktopSize extension, then checks after 3 s that the framebuffer matches the viewer.
  x11vnc announces the extension and refuses every request, so on ChoppyMini this always ends in the
  fallback to Fit. krfb has no resize support either; the same check applies there.
- In fullscreen the toolbar leaves the layout and overlays the screen when shown, so showing it does
  not resize the viewer.

Keyboard focus is the canvas having focus. Clicking the toolbar or a popover moves focus away, so
those keys and clicks stay local. While a popover is open, a scrim covers the screen so the click that
dismisses it is not sent to the desktop.

### Touch

`web/src/touchpad.js`. noVNC turns touches into gesture events on its canvas. In touchpad mode (the
default) this module takes them in the capture phase, before noVNC's own absolute handling:

| Gesture | Action |
|---|---|
| one-finger drag | moves the pointer by the finger's movement times a gain of 1 to 2.5 by speed; no button |
| tap | left click at the pointer, after 250 ms in case a drag follows; two taps double-click |
| tap, then touch and move | drag with the left button, pressed as the finger starts moving |
| press and hold, then move | drag with the left button |
| two- and three-finger tap | right and middle click |
| two-finger drag | handed to noVNC at the pointer: scrolling |
| pinch | zooms the page's view (both modes), anchored at the pointer |

Strokes count from where the finger came down, so the 50 page pixels noVNC needs to recognise a drag
are not lost. It uses noVNC's `_handleMouseMove`, `_handleMouseButton` and `_cursor.move`, the same
calls noVNC's own gesture code makes.

### Cursor

`web/src/cursor.js`. noVNC always asks the server for the cursor's shape (the Cursor and VMware cursor
pseudo-encodings) and draws a local copy. The page filters that request per connection by wrapping
`RFB.messages.clientEncodings`:

| Choice | Encodings | Result |
|---|---|---|
| Local | asked for | a copy of the cursor's shape drawn here, where you point |
| Host | left out | the server draws its real cursor into the picture at its true position |
| Both | left out | as Host, plus noVNC's dot where you point |

x11vnc draws the cursor for viewers without shape support. On ChoppyPC, the patched krfb gives
libvncserver KDE's real cursor shape and position, and libvncserver does the same.

### Keyboard mapping

VNC sends key *symbols* ("the character `{`"), not physical keys.

**x11vnc (ChoppyMini)** must choose a key on ChoppyMini's keyboard map that produces the symbol.
ChoppyMini's desktop has two layouts loaded: Finnish (`fi`, `nodeadkeys`), then US. Measured on the
real server with `scripts/x11vnc-keytest.py`:

| How the symbol arrives | Result with `-xkb` |
|---|---|
| With its Finnish modifier held (Shift or AltGr), as real typing sends it | Correct for every character tested |
| Bare, with no modifier held | Wrong for 12 to 17 symbols: x11vnc picks the key from the US layout while the Finnish layout is active (`{` → `å`, `>` → `.`, `~` → `§`) |

Symbols arrive bare from "Type as keystrokes" and from characters composed with a dead key on the
viewer (`~`, `^`). `web/src/keyhints.js` therefore wraps noVNC's `sendKey`: when a symbol that needs
Shift or AltGr on a Finnish keyboard is about to be sent and no Shift, AltGr, Ctrl, Alt or Super is
held, it sends the modifier, the key, and the modifier's release. That exact sequence was tested on the
real server and produced every character correctly. This assumes ChoppyMini's active layout is Finnish.

**krfb (ChoppyPC)** hands each key symbol to KDE's portal, and KWin finds the key in the active layout
itself, so no hints are added (`engine: "krfb"`).

### Clipboard

x11vnc implements the classic VNC clipboard: Latin-1 text. krfb and noVNC use the extended clipboard:
UTF-8. noVNC raises an event when the server's clipboard changes; the page stores that text in memory
and shows it in the Clipboard panel. It writes to the local clipboard only on *Copy to this computer*
and reads it only on *Paste from this computer*. x11vnc runs with `-noprimary`, so only explicit copies
are sent, not every mouse selection.

## Files

```text
gateway/
  main.mjs        entry point: arguments, configuration, signals
  config.mjs      configuration loading and safety validation
  access.mjs      access decision, origin check, rate limiter
  lockout.mjs     per-device wrong-password lockout, RFB handshake reader
  tailscale.mjs   whois lookup through tailscaled's local socket, cached 30 s
  vnc.mjs         VNC probe, socket connect, byte bridge, close codes
  static.mjs      in-memory static files, page settings, security headers
  server.mjs      HTTP routing, peer status reads, WebSocket upgrade, sessions
web/
  index.html      all markup: toolbar, state panel, popovers, icon symbols
  styles/tokens.css   every colour, size, duration and layer
  styles/app.css      components, using token roles only
  src/main.js     wiring and start-up (chooser or connect)
  src/settings.js this installation: machine, engine, launcher, computers
  src/session.js  connection state machine
  src/api.js      the status call and its classification, for this or another computer
  src/panel.js    state panel and status text for every state
  src/computers.js  the computer chooser and toolbar menu
  src/view.js     display modes, zoom and panning, read-out, keyboard capture, fullscreen
  src/touchpad.js touch as a touchpad, pinch
  src/cursor.js   host, local or both cursors
  src/keys.js     special keys and held modifiers
  src/keyhints.js modifier hints for bare symbols (x11vnc)
  src/clipboard.js, popovers.js, notice.js, windowing.js, prefs.js, dom.js
deploy/           ChoppyMini: the two units, example configuration, set-password.sh
deploy/choppypc/  ChoppyPC: krfb and gateway units, run-krfb.sh, krfb settings, set-password.sh,
                  example configuration, krfb-choppypc.patch
launcher/         ChoppyPC launcher for ChoppyMini: script, desktop entry, installer,
                  firefox-profile/ (settings and userChrome.css for the app window)
scripts/          build.mjs, deploy.sh (ChoppyMini), install-choppypc.sh, build-krfb.sh, dev.mjs,
                  x11vnc-keytest.py, x11vnc-latency.py, rename-migrate.sh (the one-time move
                  from the names before 0.10.0, and its undo)
test/             unit tests, browser tests, the fake VNC server
```

## The app window on ChoppyPC

The launcher starts Firefox with a dedicated profile whose `userChrome.css` hides the tab strip and
toolbars. KDE's taskbar maps a window to an application by checking, in order, the program's file
name against each menu entry's `StartupWMClass`, then the window's app id. Firefox's menu entry
claims `firefox`, so a window from `/usr/lib/firefox/firefox` is always shown as Firefox whatever app
id it sets. The launcher therefore runs a copy of Firefox's 600 KB start-up program named
`choppyremote`, in a private directory that links to everything else in `/usr/lib/firefox`.
Firefox finds its libraries next to the program it was started as, so it runs normally, and KDE
matches the program name to this launcher's entry (`StartupWMClass=choppyremote`). The copy is
rebuilt when the installed Firefox's file list, build id or start-up program changes.

## Decisions and alternatives

| Decision | Alternative considered | Reason |
|---|---|---|
| Attach to the existing session (x11vnc, krfb) | A virtual desktop (Xvnc, xrdp) | The request is to control the desktop that exists |
| VNC + noVNC | RDP, RustDesk, Sunshine | Browser-native client, no extra service or account; krfb is KDE's own server |
| Own small gateway | `websockify` as is | Access rules (account, device, Origin, limits, lockout) and distinct failure reporting need code in that position anyway |
| VNC on a unix socket | Loopback TCP port | No port for another local user or a misconfiguration to reach |
| krfb in a private network namespace | Firewall rules | No root needed, and the guarantee lives in the unit itself |
| Patched krfb in a private prefix | Patching the system package | The system krfb stays untouched; the patch is rebuilt against what Arch installs |
| Lockout in the gateway | fail2ban on the host | The gateway is the only place that knows both the device and the login result |
| Node for the gateway | Go, Python | One toolchain with the frontend build; bundle is one file |
| No framework in the frontend | React or similar | One screen and a few dozen controls; plain modules are shorter and need only esbuild |
