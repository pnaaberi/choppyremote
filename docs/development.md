# Development

Work happens on ChoppyPC in `~/projects/choppyremote`. ChoppyMini receives built files only;
ChoppyRemote on ChoppyPC is installed from this checkout.

## Requirements

Node 22 or newer and npm. For browser tests: Chromium at `/usr/bin/chromium` (or set `CMR_CHROMIUM`)
and Playwright's Firefox build (`npx playwright-core install firefox`, once).

```bash
npm ci
```

Development dependencies: `esbuild`, `@novnc/novnc`, `ws`, `playwright-core`. `ws` and noVNC are
bundled into the deployed files; nothing is installed on ChoppyMini.

## Commands

| Command | What it does |
|---|---|
| `npm test` | Gateway tests: configuration safety, access decision, rate limiter, HTTP and WebSocket rules |
| `npm run build` | Builds `dist/`: `gateway.mjs`, `public/` with hashed bundles, `VERSION` |
| `npm run test:e2e` | Browser tests in Chromium and Firefox against the fake VNC server (build first) |
| `CMR_BROWSERS=firefox npm run test:e2e` | One browser |
| `CMR_SHOTS=1 npm run test:e2e` | Also writes screenshots of every state to `test-results/<browser>/` |
| `npm run dev` | Preview at http://localhost:4590 with the fake desktop (password `testpass`) |
| `CMR_DEV_RESIZABLE=1 npm run dev` | Preview with a fake server that accepts resolution requests |
| `scripts/deploy.sh` | ChoppyMini: test, build, upload, switch, verify. See [Operations](operations.md#deploy) |
| `scripts/install.sh` | Any computer: checks prerequisites, detects the desktop, asks name and devices, installs, checks. See [Getting started](getting-started.md) |
| `scripts/install-x11.sh`, `scripts/install-kde.sh` | The per-desktop installers it runs (`--allow`, `--name`, `--rollback`; `install-x11.sh --release` for `deploy.sh`) |
| `scripts/check.sh` | Plain-language health check of this computer's installation |
| `scripts/uninstall.sh [--purge\|--dry-run]` | Removes the services and the published port |
| `scripts/install-choppypc.sh` | ChoppyPC's name for `install-kde.sh` (also runs the finished rename move) |
| `scripts/build-krfb.sh [--check\|--force]` | Build the patched krfb at the installed Arch version |

## The fake VNC server

`test/support/fake-rfb.mjs` speaks enough RFB 3.8 for noVNC: VNC authentication, a test pattern with
one coloured square per corner, and optional resolution changes. It records everything the client sends:

| Property | Content |
|---|---|
| `pointerEvents` | `{ x, y, mask }` for every pointer message |
| `keyEvents` | `{ keysym, down }` |
| `clipboardTexts` | Text sent to the server's clipboard |
| `encodings` (per connection) | The encodings the client asked for, latest list (cursor choices) |
| `resizeRequests` | Resolution requests |
| `authAttempts`, `sessionsStarted`, `activeSessions` | Counters |

Switches for failure cases: `dropConnections()`, `stop()` and `start()`, `stallAuthentication`,
`resizable`, `refuseResize`, `resize(width, height)`, `sendCutText(text)`.

Tests assert on that record, not on what the page drew: which remote pixel a click reached, which key
symbols arrived and in what order, how many resize requests were sent.

`test/support/stack.mjs` starts the real gateway against the fake server on `localhost` with the
test-only `devIdentity`, plus any extra configuration (`installation`: another machine and engine, a
computer list, lockout limits). The gateway's configuration validation refuses `devIdentity` for any
origin that is not `localhost`, and the identity still has to pass the allowlists.

## What the tests cover

- **Gateway, `test/unit/` (45 tests):** loopback-only binding, https-only origins, empty allowlists,
  machine, engine and computer-list validation (no markup or shell syntax), page personalisation,
  every denial reason, fail-closed whois, exact Origin, rate limiter, security headers, CORS for peer
  pages only, 404 for traversal attempts, 405 for other methods, session and rate close codes, public
  favicon and nothing else public; lockout rules (window, doubling, cap, reset), the RFB handshake
  reader with split and merged bytes, and a real gateway locking a device out with close code 4423.
- **Browser, `test/e2e/remote.test.mjs` (44 tests per browser):** password prompt before any desktop
  connection; wrong password reported once; lockout after repeated wrong passwords; reconnect cycles
  without leaked sessions; pointer accuracy at four corners and the centre across five window sizes,
  three display scales, 1:1 with scrolling, 2× zoom with edge margins, and after a server-side
  resolution change; pinch zoom from Fit to 4× and back; drag, right-click, wheel; touch as a
  touchpad (relative strokes without jumps, taps at the pointer, tap-and-drag, double tap, hold-drag,
  two-finger scroll, direct mode) and, in Chromium, real touch strokes and pinch through the DevTools
  Protocol; the cursor choices (encodings live and after reload, local pointer per mode); the display
  modes including both unsupported resize cases; Finnish characters; modifier hints; a krfb
  installation (name, no hints, UTF-8 clipboard, no launcher, its own commands); keyboard release; held
  keys released on focus loss; special keys; toolbar and popover input staying local; view-only;
  clipboard both ways; automatic reconnect, bounded reconnect, Cancel; first-check retries; unreachable,
  gateway down, not authorized, handshake timeout; second-window takeover, pop-up handover, blocked
  pop-up, pop-up turned into a tab, app-window marker; toolbar overflow at five widths; connection details.
- **Browser, `test/e2e/chooser.test.mjs` (3 tests per browser):** two gateways that list each other, one
  that refuses the test device and one offline; the chooser before connecting, Open to the other
  computer and its password, the toolbar menu, phone width, and a single computer connecting as before.

Pointer assertions allow about one page pixel: browsers report the mouse in whole page pixels, and
when the desktop is scaled down one page pixel covers more than one remote pixel.

## Keyboard check on the real server

The browser tests prove which key symbols the page sends. Whether x11vnc turns them into the right
characters depends on ChoppyMini's keyboard map, so that half is checked on the machine itself:

```bash
scp scripts/x11vnc-keytest.py choppymini:tmp/ && ssh choppymini python3 tmp/x11vnc-keytest.py -- -xkb
```

It starts a second, throwaway x11vnc for a few seconds on its own private unix socket (no TCP, no
password, reachable only by the same user), opens a small text box on the desktop, sends key events
and compares what the box received. `CMR_KEYTEST_MODES` selects `modifiers` (real typing), `hinted`
(what the page sends for a bare symbol), `bare` and `unicode` (two approaches that fail, kept as a
record). Run it after changing x11vnc options or the desktop's keyboard layout. It types into a
visible window, so tell whoever is at the screen.

## Latency check on the real server

```bash
scp scripts/x11vnc-latency.py choppymini:tmp/ && ssh choppymini python3 tmp/x11vnc-latency.py --label test -- -xkb -repeat -wait 5 -defer 5 -allinput
```

Same throwaway, socket-only x11vnc as the keyboard check. It times key press and pointer move to the
first byte of the next screen update, counts screen updates during a three-second drag, and reports
x11vnc's CPU. `--server-cursor` times x11vnc alone; `--quality` and `--compression` set what the
client asks for. Runs vary by 10 to 20%, so repeat before concluding anything. It moves the real
pointer and shows a window for about 30 seconds. Results from 10 November 2026 are in the
[test report](test-report.md#latency).

## Design system

All visual values are defined once in `web/styles/tokens.css`: palette steps, then semantic roles for
surfaces, lines, text, accent and state, type, spacing, sizes, radii, elevation, motion and layers.
`web/styles/app.css` uses the roles only. To add a value, add a role first.

One dark theme by design: the page frames a remote screen, and a neutral dark surround keeps that
screen the brightest thing in the window. Positions computed at run time (popover placement, noVNC's
canvas scaling) are measured geometry, not style values.

| Component | Variants and states | Selector / source |
|---|---|---|
| Toolbar | normal; fullscreen overlay; two fixed rows under 40rem; accent line when the keyboard is captured | `.toolbar` |
| Computer menu | the machine's name as a button with a chevron when there is a choice; shortened to the name under 52rem | `.brand-button` |
| Computer row | ok, busy, danger, idle tones; this computer marked; Connect, Open or nothing | `.computer`, `src/computers.js` |
| Button | neutral, primary, disabled | `.button`, `.button-primary` |
| Icon button | rest, hover, expanded, tooltip, new-content mark | `.icon-button`, `[data-tip]`, `.button-mark` |
| Segmented control | pressed, not pressed | `.segmented`, `.segment` |
| Key button | rest, held, disabled | `.key` |
| Status | idle, busy, ok, danger: dot plus text | `.status`, `data-tone` |
| Badge | view only | `.badge` |
| State panel | one per connection state; optional layer line, command row, password form | `.panel`, `src/panel.js` |
| Popover | standard, wide; scrim over the screen | `.popover`, `src/popovers.js` |
| Choice | radio, checkbox, with help text | `.choice` |
| Field | input, textarea, label, help, error | `.input`, `.field-*` |
| Details list | name and value rows | `.details` |
| Notice | timed or sticky, optional link | `.notice` |
| Tooltip | centred, end-aligned | `[data-tip]::after` |

Accessibility baseline: native buttons, inputs and form; every control has a visible label or an
`aria-label`; pressed, expanded and invalid states are exposed; the status is a polite live region;
focus is visible; state is never colour alone (text, underline or shape accompanies it); reduced
motion removes the transitions.

The favicon follows ChoppyMini's favicon standard: one SVG on a 64-unit grid with edges on multiples of
four, checked at 16 and 32 px on light and dark.

## Conventions

- Plain ES modules, descriptive names, comments for intent and safety limits.
- No secrets, e-mail addresses or host-specific identifiers in code. The deploy script reads them from
  Tailscale; the launcher reads its address from a file written at install time.
- noVNC is used through its public API, with documented exceptions that depend on the pinned version
  1.7.0: `_supportsSetDesktopSize` (resize support), `_keyboard._allKeysUp()` (release keys when the
  toolbar takes focus), wrapping `sendKey` (modifier hints), `_handleMouseMove`, `_handleMouseButton`
  and `_cursor.move` (touchpad), wrapping `RFB.messages.clientEncodings`, `_sendEncodings`,
  `_cursorImage` and `_refreshCursor` (cursor choice), and the gesture events on its canvas. Re-check
  them when upgrading noVNC; the browser tests cover all of them.
- Commits use the repository's configured identity, with no AI attribution lines.
