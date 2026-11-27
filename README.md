# ChoppyRemote

**New here? Start with [Getting started](docs/getting-started.md)**: install on any Linux computer
with an X11 desktop or KDE Plasma on Wayland, in about 15 minutes.

A browser remote desktop for the computers on this tailnet. It shows and controls the desktop session
that is already running on each machine's own display; it does not create a second, virtual desktop.
Two installations of the same code (named ChoppyMini Remote and ChoppyPC Remote before 0.10.0):

| Computer | Address | Desktop | Desktop server |
|---|---|---|---|
| ChoppyMini | https://choppymini.your-tailnet.ts.net:3590/ | Cinnamon on X11 | x11vnc |
| ChoppyPC | https://choppypc-1.your-tailnet.ts.net:3590/ | KDE Plasma on Wayland | krfb (patched), see [ChoppyRemote on ChoppyPC](docs/choppypc.md) |

Opening either address shows **Choose a computer** with both machines and whether each is ready for
the device you are on. Each computer asks for its own desktop password.

- **Without Tailscale:** `scripts/install.sh --no-tailscale` sets a computer up to be reached through
  an SSH tunnel instead; see [Getting started](docs/getting-started.md#without-tailscale). The two
  installations below use Tailscale.
- **Who can connect:** your Tailscale account, on the devices listed in each computer's gateway
  configuration. Today: ChoppyMini accepts ChoppyPC, the MacBook, the iPhone and the Steam Deck;
  ChoppyPC accepts the MacBook, the iPhone, ChoppyMini and the Steam Deck.
- **On ChoppyPC:** *ChoppyRemote* in the application menu, or `choppyremote`, opens ChoppyMini
  in an app window with no browser tabs, toolbars or menus (`--chromium` for Chromium, `--browser` for
  an ordinary window).
- **Source of truth:** this repository on ChoppyPC (`~/projects/choppyremote`). ChoppyMini holds a
  copy and its built releases in `~/services/web/choppyremote`; on ChoppyPC the same path holds
  ChoppyPC's releases.

## Documentation

| Document | Read it for |
|---|---|
| [Getting started](docs/getting-started.md) | Installing on a new computer, connecting, adding computers and devices, fixing problems |
| [User guide](docs/user-guide.md) | Choosing a computer, every control, display modes and zoom, mouse, touch, cursor, keyboard, clipboard, windows, limits |
| [ChoppyRemote on ChoppyPC](docs/choppypc.md) | The ChoppyPC installation: krfb, its network namespace, the patched build, setup, limits |
| [Operations](docs/operations.md) | Start, stop, restart, logs, password, allowlist, deploy, rollback, removal, troubleshooting |
| [Broadcast](docs/broadcast.md) | Showing a screen and your voice to someone outside the tailnet through a read-only watch link |
| [Security](docs/security.md) | Who can get in, what each check does, the lockout, what is not protected |
| [Architecture](docs/architecture.md) | Components, configuration, request rules, state machine, chooser, input, cursor, file map |
| [Development](docs/development.md) | Build, tests, the fake VNC server, design tokens and components |
| [Test report](docs/test-report.md) | What was verified and how, measured load, what is untested |
| [Changelog](CHANGELOG.md) | Releases |
| [Agent notes](AGENTS.md) | Rules for automated agents working in this repository |

## How it fits together

```text
Browser on an allowed tailnet device
  → HTTPS / WSS, tailnet only        Tailscale Serve on the computer, port 3590
  → http://127.0.0.1:3590            gateway   (Node: page, access checks, lockout, WebSocket bridge)
  → a private unix socket
  → the desktop server               ChoppyMini: x11vnc on X display :0
                                     ChoppyPC:   socat → krfb in a private network namespace
                                                 → KDE's screen-sharing portal
```

The remote-desktop protocol is VNC, with noVNC in the browser. This project is the gateway, the
interface around noVNC, and the setup of each desktop server.

## Everyday commands

On ChoppyMini (from elsewhere, prefix with `ssh choppymini`):

```bash
systemctl --user status choppyremote-gateway choppyremote-vnc   # state
systemctl --user stop choppyremote-gateway choppyremote-vnc     # turn remote access off
systemctl --user start choppyremote-gateway choppyremote-vnc    # turn it on
journalctl --user -u choppyremote-gateway -n 50                      # who connected, what was refused
```

On ChoppyPC (from elsewhere, prefix with `ssh choppypc-1`):

```bash
systemctl --user status choppyremote-gateway 'app-org.kde.krfb@choppyremote'
journalctl --user -u choppyremote-gateway -n 50
```

Stopping these services never touches the desktop session or its programs. Changing a password,
allowing another device, deploying and rolling back are in [Operations](docs/operations.md).

## Limits to know about

- **After a reboot, someone must log in at the computer once.** The desktop session exists only after a
  login at the machine; automatic login was deliberately not enabled. On ChoppyPC, KDE may also ask
  there once to allow screen sharing.
- **A sleeping computer cannot be woken from here.**
- **The lock screen is not bypassed.**
- **It is the real, shared screen.** Anyone at the machine sees what you do.
- **The remote resolution cannot be changed from the viewer.** Both desktop servers refuse; the page
  explains this and stays on Fit. Zoom (2× or pinch) magnifies instead.
- **The browser keeps some shortcuts** (Ctrl+W, Ctrl+T, Alt+Tab, Super). Use the Special keys menu.
- **Clipboard text to ChoppyMini is Latin-1.** Finnish letters pass; `€` does not. ChoppyPC takes UTF-8.
- **No audio and no file transfer.**

More detail, with the reasons, is in the [User guide](docs/user-guide.md#limits).

## License

MIT, see [LICENSE](LICENSE). One exception: `deploy/choppypc/krfb-choppypc.patch` modifies krfb and is
offered under krfb's license, GPL-2.0-or-later.

## Third-party software

noVNC (MPL-2.0) and ws (MIT) are bundled. x11vnc (GPL-2.0-or-later), krfb (GPL-2.0-or-later) and socat
(GPL-2.0) run as separate system programs; ChoppyPC runs krfb rebuilt locally with
`deploy/choppypc/krfb-choppypc.patch`. See `THIRD-PARTY-NOTICES.txt`.
