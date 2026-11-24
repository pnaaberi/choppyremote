# Test report

What was verified, and how, from the first release on 10 November 2026 to 0.9.1 on 15 November 2026.
Each item is marked **Verified** (tested, with how), **Verified by the owner** (seen on the real
screen), **Partly** (one half tested, the other reasoned), or **Not tested**. Sections are in the order
the work was done; [Known gaps](#known-gaps) lists what is still open.

## Current status, 0.9.1

| Suite | Result |
|---|---|
| Gateway, `npm test` | 45 of 45 pass |
| Browser, `npm run test:e2e`, Chromium | 47 pass (44 + 3 chooser) |
| Browser, `npm run test:e2e`, Firefox | 46 pass, 1 skipped (the real-touch test drives Chromium's DevTools Protocol) |

| Area | Status | How |
|---|---|---|
| ChoppyMini from ChoppyPC | Verified by the owner | Daily use since 10 November; drawing, typing, separate app window, taskbar icon |
| ChoppyPC from the Steam Deck | Verified by the owner | Connects, shows the desktop, touch as a touchpad, 2× and pinch zoom, host cursor |
| Computer chooser | Verified | Browser tests across two gateways; live page on ChoppyPC showed ChoppyMini "Ready" and ChoppyPC "This device"; status reads allowed only for the exact peer origin (headers checked live) |
| Wrong-password lockout | Verified | Browser and unit tests; one deliberate wrong password logged on ChoppyMini (x11vnc) and recognised from ChoppyPC's real krfb |
| krfb confinement on ChoppyPC | Verified | No listener on the host's port 5900; connection refused from ChoppyMini; only the unix socket answers |
| Host cursor on ChoppyPC | Verified by the owner | Real KDE cursor, about 60 updates a second, shape changes shown |
| Tap-and-drag out of Pegline | Not confirmed | Built from Pegline's own source (a drag must move within 450 ms); tested with synthetic and real touch, not yet tried on the Deck with Pegline |

## First release, 10 November 2026

Version tested: `0.2.0`, build `0.2.0+4b0be54efee1`. `0.2.1` changes the x11vnc polling options;
see [Latency](#latency).

## Environment

| | |
|---|---|
| ChoppyMini | Macmini5,1, 4 threads, 7.7 GB RAM, Ubuntu 24.04, X11 Cinnamon session on `:0`, Dell U2723QE at 2048×1280, keyboard layouts `fi(nodeadkeys),us` |
| Server software | x11vnc 0.9.16 (LibVNCServer 0.9.14), Node 22.23, Tailscale 1.104 |
| ChoppyPC | CachyOS, KDE Plasma 6.8.2 on Wayland, one 1920×1080 monitor, Finnish layout; from 15 November also a server: krfb 26.08.3 (patched), socat, Node 26, Tailscale 1.104 |
| Other viewers | Steam Deck (steamdeck), MacBook, iPhone |
| Browsers | Automated: Chromium 156 and Firefox 159 (Playwright build), headless. Live: the browser pane of the Claude desktop app (Chromium-based) and the owner's own Firefox 159 |

## Automated tests at the first release

| Suite | Result |
|---|---|
| Gateway, `npm test` | 29 of 29 pass |
| Browser, `npm run test:e2e`, Chromium | 31 of 31 pass |
| Browser, `npm run test:e2e`, Firefox | 31 of 31 pass |

These run the real gateway and frontend against a fake VNC server that records what reaches it.
The list of what they cover is in [Development](development.md#what-the-tests-cover).

## Live checks on the real ChoppyMini

| Area | Status | How it was checked | Result |
|---|---|---|---|
| Connection through Tailscale | Verified | Page loaded from the tailnet address in two browsers; gateway log | Password prompt, then the real desktop at 2048×1280 |
| Pointer position | Verified | Mouse moved in the page; ChoppyMini's real pointer read with `xdotool getmouselocation` | Centre: page computed 1024,626 and the server reported 1024,626. Top-left corner: expected about 5,6, server reported 4,6 and 3,6 (63% scale, one page pixel is 1.6 remote pixels) |
| Pointer at the other corners, drag, wheel on the real desktop | Partly | Automated against the fake server at five sizes and three display scales; on the real desktop only the centre and one corner were read back | The owner was using the desktop at the same time, which made further read-backs unreliable |
| Clicks | Verified | A two-button dialog was opened on the desktop and its "Target button" clicked through the page at 27% scale | The dialog reported that button; the server's pointer was at 582,190 for an aimed 582,192 (one page pixel is 3.6 remote pixels at that scale) |
| Typing with a real Finnish keyboard | Partly | Browser side: automated tests show the key symbols the page sends. Server side: `scripts/x11vnc-keytest.py` sent those symbols, with modifiers held as a keyboard does, to a throwaway x11vnc on the real desktop | Every test character correct in 3 of 3 runs at 30 ms per key: `aäöå-+,.<'1 AÄÖÅ_?;:>*!"#¤%&/()=^`` `@£$€{[]}\~|`. Not typed by hand through the page by the tester: the pane's synthetic keyboard does not produce real key events |
| Symbols sent without a modifier (Type as keystrokes, dead keys) | Verified for the server half | Same tool, `hinted` mode: the exact sequence the page now sends | Before the fix 12 to 17 symbols came out wrong. With modifier hints: all correct in 5 of 5 runs at 8, 15 and 30 ms per key |
| Dead-key characters typed in Firefox | Not tested | The fix assumes Firefox delivers `~` and `^` as key events after the dead key; this was not observed on a real keyboard | |
| Clipboard, ChoppyPC to ChoppyMini | Verified | Sent from the page, read ChoppyMini's clipboard with a GTK script | `from ChoppyPC: åäö ÅÄÖ test 1` arrived intact. GTK logged an encoding warning and fell back to another text format; an application that accepts only UTF-8 clipboard text may show Finnish letters wrongly |
| Clipboard, ChoppyMini to ChoppyPC | Verified | Set ChoppyMini's clipboard with a GTK script, read the page's panel | `copied on ChoppyMini: äö 42` appeared; the toolbar mark showed; nothing was written to the local clipboard |
| Fit and 1:1 | Verified | Read the canvas geometry in the page | Fit: 563×351.9 for 2048×1280, ratio 1.6 kept. 1:1: 2048×1280 with scrolling in both directions |
| Window resizing | Verified | The pane was resized from 1285×876 to 563×876 while connected | Stayed connected, rescaled to 27%, toolbar switched to its two-row layout, no reconnect in the gateway log |
| Resize remote desktop | Verified | Selected the mode on the real server | x11vnc announced the feature, then answered "Resize is administratively prohibited". The page fell back to Fit; `xrandr` confirmed 2048×1280 unchanged |
| Recovery when x11vnc restarts | Verified | `systemctl --user restart choppyremote-vnc` with two viewers connected | Both closed at 16:00:51 and reopened at 16:00:52 without a password prompt |
| Recovery when the gateway restarts | Verified | Deploy restarted the gateway with two viewers connected | Both closed at 17:27:35 and reopened at 17:27:37 |
| Desktop survives viewer disconnects | Verified | A marker window was opened before the x11vnc restart | Still there afterwards |
| No duplicate sessions | Verified | Gateway log across both restarts | Two browsers, two sessions, before and after |
| Wrong password on the real server | Not tested | Tested against the fake server only. The tester does not enter the real password, right or wrong | |
| Access: wrong or missing Origin | Verified | `curl` WebSocket upgrades through the tailnet address | 403 for another site, for the host without the port, and for no Origin; 101 for the page's own origin |
| Access: no identity | Verified | `curl` on ChoppyMini's loopback port, with and without the Serve host name | 403 `wrong-host`, 403 `no-identity` |
| Access: device not on the list | Verified | `curl` from ChoppyMini itself through the tailnet address | 403 `device-not-allowed` |
| Access: another tailnet user | Not tested | No second account was available; covered by the gateway tests | |
| Listeners | Verified | `ss` on ChoppyMini; connection attempts from ChoppyPC | Gateway on `127.0.0.1:3590` only; x11vnc has no TCP listener; ports 3590 and 5900 closed on the LAN address; 5900 closed on the tailnet addresses; no Funnel configured |
| Fullscreen | Not tested | Headless browsers and the pane cannot exercise it | Layout logic is covered by code review only |
| Chromium keyboard capture in fullscreen | Not tested | Same | |
| Open in separate window | Partly | Automated in both browsers, including the blocked pop-up case | Not exercised on the live address |
| Launcher | Partly | Installed; desktop entry validates; run once against an address that does not answer | It printed the reason, sent a desktop notification and exited without opening a browser. Not started from the menu, and the browser-opening path was not run by the tester |
| Favicon | Verified | XML parse; 16 and 32 px rasters inspected on light and dark; live response | 200, `image/svg+xml`, bytes identical to source, served without identity; the page itself still needs identity |

## Measured load on ChoppyMini

CPU is the service's own accounting from systemd over the stated window, as a share of one of four
cores. Memory is resident size.

| Situation | x11vnc | Gateway | Traffic |
|---|---|---|---|
| No viewer, 60 s | 0.12%, 20 MiB | 0.0%, 59 MiB at start, 36 to 38 MiB later | none |
| One viewer, static screen, 30 s | 2.5%, 24 MiB | 0.0%, 36 MiB | almost none |
| Two viewers, static screen, 20 s | 1.0%, 23 MiB | 0.0%, 38 MiB | none |
| Two viewers, an animated dialog moved twice a second, 20 s | 11.5%, 26 MiB | 1.2%, 38 MiB | 2.1 MiB in 20 s to both viewers together |
| A 25-minute session, mostly idle | | | 2.2 MiB to the viewer, 15 KiB from it |

Machine load average stayed between 1.2 and 1.7 throughout, which is where it was before the service
existed (0.96 to 1.41 at first inspection). Video playback or full-screen redraws were not measured
and will cost more.

## App window, 11 November 2026 (0.3.0 and 0.3.1)

| Check | Status | How | Result |
|---|---|---|---|
| Firefox app window hides browser chrome | Verified | The real Firefox 159.0.1 was started headless on a fresh copy of the app-window profile and measured through its automation interface | Without the stylesheet: tab strip and toolbar 85 px tall. With it: 0 px; the page fills the window (1200×799 of 1200×800). One window, one tab, the remote page, no welcome tabs |
| Alt key settings applied in that profile | Verified | Same run | Menu focus on Alt off, menu access key off |
| Cause of tabs and menus in the separate window | Verified | Read ChoppyPC's Firefox setting | `browser.link.open_newwindow.restriction` is 0, so Firefox turns every pop-up into a tab |
| Pop-up, blocked pop-up, pop-up turned into a tab, app-window marker | Verified against the fake server | Browser tests in Chromium and Firefox | 33 of 33 per browser pass; the password is not handed to a tab |
| App window on the real screen | Not tested | The tester cannot see ChoppyPC's screen | To be confirmed by the owner |
| The `choppyremote:` link reaching the desktop from Firefox | Verified with a stand-in, after a fix | Real Firefox 159 headless, throwaway profile, a throwaway scheme whose handler only wrote a marker file, permission prompt disabled | 0.3.0 loaded the link in a hidden frame: Firefox blocks that (`dom.block_external_protocol_in_iframes` is true) and **the handler never ran**. A followed link, immediately or 400 ms after the click, reached the handler and left the page loaded. With no handler installed the page also stayed loaded. Fixed in 0.3.1 |
| The real launcher started by that link from the owner's Firefox | Not tested | Needs the owner's screen and Firefox's one-time permission prompt | Handler registration checked with `xdg-mime` and `gio mime` |
| App window appearance | Verified headless | Screenshot of the whole Firefox window in the chrome context | Only the page: toolbar, status and controls, no tab strip, address bar or menus; the separate-window button is hidden. The desktop's own title bar is not part of this picture |
| Chromium app window | Not tested | Same reason | |
| Taskbar icon of the app window (0.3.3) | Verified | KDE's source for the installed Plasma 6.8.2 and KWin, a KWin script limited to the app window's process, and the real Firefox started from the private copy | Cause confirmed: KWin reported the window as program `firefox` with app id `choppyremote`, and the taskbar checks the program name first. Firefox from the copy reports its program as `choppyremote`, loads the live page and hides the browser chrome. On 11 November, after a restart from the menu, KWin reported program, class and app id all as `choppyremote`, and the owner confirmed the taskbar shows the ChoppyMini Remote icon |

## First-check retries, 11 November 2026 (0.3.2)

Prompted by the owner seeing "Can't reach ChoppyMini" once while the network was otherwise fine. The
cause of that one failure was not found: the gateway logged no request from ChoppyPC at the time, and
minutes later Tailscale was direct at 2 ms and a fresh app window loaded normally.

| Check | Status | Result |
|---|---|---|
| Two refused checks, then an answer | Verified, both browsers | The panel showed "attempt 2 of 4", then the password prompt; three status requests in total |
| No answer at all | Verified, both browsers | Four requests with the pauses between them, then "Can't reach ChoppyMini" |
| A refusal (403) | Verified, both browsers | Reported after one request |
| Cancel during the retries | Verified, both browsers | No further requests |
| The real wake-from-sleep case | Not tested | |

## ChoppyRemote on ChoppyPC and the password lockout, 15 November 2026 (0.4.0, 0.4.1)

| Check | Result | Evidence |
|---|---|---|
| krfb unreachable from the network | Verified | Nothing listens on ChoppyPC's own port 5900; a TCP connection from ChoppyMini to ChoppyPC's tailnet address on 5900 is refused. Only the unix socket answers, with RFB 3.8 and VNC authentication only. |
| Allowlist on ChoppyPC | Verified | From ChoppyMini (listed): status and page, titled "ChoppyPC Remote". From ChoppyPC itself (not listed): 403. |
| Serve routes | Verified | One port added (3590, tailnet only); 443, 8090, 8443 (Funnel) and 8446 unchanged. |
| Desktop from the Steam Deck | Verified by the owner | Session opened through the gateway and stayed up; about 110 MB of screen updates in the first minutes. krfb used about 15 % of one core and 140 MB while streaming. |
| Screen-sharing permission survives krfb restarts | Partly | Two restarts did not ask again at the PC. Not yet tested across a reboot. |
| Lockout, x11vnc | Verified | One deliberate wrong password from ChoppyPC to ChoppyMini logged `auth-failed node=choppypc-1 failures=1`. |
| Lockout, krfb | Verified | The handshake reader, run against ChoppyPC's real krfb socket, reported a deliberately wrong password as rejected. |
| Host cursor on ChoppyPC (0.9.1) | Verified by the owner | Patched krfb: KDE's real cursor at its true position, about 60 updates a second, shape changes (grab hand and back) shown; checked on the Steam Deck. |
| Not yet tested | Open | MacBook, iPhone and ChoppyMini as viewers of ChoppyPC; the lock screen over krfb; the clipboard while krfb has no focus; Finnish characters typed from a Mac. |

## The rename to ChoppyRemote, 15 November 2026 (0.10.0)

| Item | Status | How |
|---|---|---|
| Migration and undo | Verified | `test/unit/rename-migrate.test.mjs`: each machine and the launcher in a throwaway home with a stand-in systemctl; files, config names, release and units back exactly after `--undo` |
| ChoppyMini under the new names | Verified | `choppyremote-gateway` and `choppyremote-vnc` active and enabled, socket in `/run/user/1000/choppyremote/`, `/api/status` from ChoppyPC: desktop server available; health check 44 unrelated failures before and after |
| ChoppyPC under the new names | Verified | `choppyremote-gateway` and `app-org.kde.krfb@choppyremote` active, patched krfb rebuilt at the new path, `/api/status` from ChoppyMini: desktop server available |
| Signing in to both, KDE's portal | Verified by the owner | Both computers connect with the password; KDE did not ask again after the krfb unit was renamed |
| Launcher and taskbar pin | Verified | Address and Firefox profile moved, menu entry validated, the pin now names `choppyremote.desktop` |

## Latency

Measured on ChoppyMini with `scripts/x11vnc-latency.py`, which acts as a VNC client on the machine
itself and times "input sent" to "first byte of the next screen update". The network and the browser
are not included; the network adds 1 ms (direct LAN path through Tailscale).

| Measurement | Before (x11vnc defaults: `-wait 20 -defer 20`) | Deployed (`-wait 5 -defer 5 -allinput`) |
|---|---|---|
| Key press to update, median | 74 ms | 63 and 70 ms (two runs) |
| Pointer move to update, median | 92 ms | 59 and 69 ms |
| Screen updates while dragging at 60 moves a second | 18 to 23 a second (four runs) | 23 to 30 a second (six runs) |
| Typical gap between updates while dragging | 43 to 51 ms | 31 to 41 ms |
| x11vnc alone, pointer painted by x11vnc | 22 ms | 15 ms (with `-wait 5 -defer 5`) |
| Production x11vnc, one viewer, static screen, 30 s | 2.5% of one core | 2.5% of one core |
| Test instance at rest with its test client attached | about 4.5% of one core | about 7.5% |
| Test instance during the drag | 7 to 8% | 10 to 13% |

What the numbers say:

- About 22 ms of each response is x11vnc. Roughly 50 ms is the application redrawing and Cinnamon's
  compositor presenting the frame, which x11vnc options cannot change.
- Polling faster moved single-event times only a little. Its real effect is on continuous motion:
  about 30% more updates while drawing.
- Lighter compression, `-pointer_mode 1`, `-nonap` and `-setdefer -2` made no measurable difference.
  `-pointer_mode 4` produced no updates during a drag and must not be used.
- The runs vary by 10 to 20% from one to the next, and some were taken while a real viewer was
  connected. Treat differences smaller than that as noise.
- CPU with no viewer connected was not re-measured after the change, because a viewer was connected.
  Before the change it was 0.12% of one core.
- Finnish key mapping was re-checked with the deployed options: both typing styles pass, twice.

## Problems found and fixed during testing

| Problem | Fix |
|---|---|
| "-rfbport 0" left x11vnc listening on `[::]:5900` | `-rfbportv6 0`, plus `RestrictAddressFamilies=AF_UNIX` in the unit |
| `-localhost` made x11vnc reject its own unix-socket clients | Removed; the socket's directory permissions do that job |
| Bare symbols mapped through the US layout (`{` → `å`) | Modifier hints in `web/src/keyhints.js` |
| "Type as keystrokes" used key symbols x11vnc had to improvise keys for | Uses noVNC's own symbol table and paces keys at 12 ms |
| x11vnc announces resolution changes, then refuses them | The page verifies the result and explains the fallback; test added |
| Narrow windows wrapped the toolbar into three or four rows | Two fixed rows under 40rem |
| krfb always listens on every interface (ChoppyPC) | Private network namespace for its unit; socat to a unix socket |
| `set-password.sh` (ChoppyPC) scrambled the password with the wrong constant (`0x1001` for KDE's `0x1001F`) | Fixed from KDE's source; the owner set the password again |
| krfb showed a placeholder cursor stuck at the top left and dropped moves along one axis | Patch: KDE's cursor metadata to libvncserver; `&&` for `\|\|` |
| Host cursor updated 20 times a second and lost shape changes | Patch: 16 ms update timer; cursor bitmaps kept when their frame arrives |
| Touch jumped between strokes; one-finger drag held the button | Touchpad mode in `web/src/touchpad.js` |
| 2× zoom: edge clicks landed in the margin beside the desktop | Panning maps to the desktop's own edges, with a margin and edge zones |
| The computer menu was hidden at narrow widths | Shown, shortened to the name, under 52rem |
| The ChoppyPC installer copied a file by a relative path after changing directory | Absolute paths |

## Known gaps

1. Hand typing through the page with a physical Finnish keyboard, including dead keys, on ChoppyMini;
   and Finnish characters typed from the MacBook (Option key) on either computer.
2. The MacBook, the iPhone and ChoppyMini as viewers of ChoppyPC; the MacBook, the iPhone and the
   Steam Deck as viewers of ChoppyMini. The access rules are tested; the devices themselves are not.
3. The lock screen over krfb on ChoppyPC: whether it is shown and accepts input.
4. Whether KDE asks again for screen-sharing permission after a reboot of ChoppyPC (krfb restarts did
   not ask).
5. The clipboard on ChoppyPC while krfb has no window focus (Wayland may refuse it).
6. Dragging out of Pegline with tap-and-drag on the Deck.
7. Fullscreen and the Chromium app window were not exercised.
8. Port 3590 is not yet in ChoppyMini's Serve manifest (see [Operations](operations.md#housekeeping-on-choppymini)).
9. The favicon is not in ChoppyMini's shared favicon checker: that tool fetches each page over loopback
   without an identity, which this gateway refuses by design. The same checks were done by hand.
