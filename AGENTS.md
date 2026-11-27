# ChoppyRemote: notes for agents

Read `README.md` first. It is the operator contract: both installations, access model, commands,
limits. `docs/architecture.md` explains how the parts fit; `docs/choppypc.md` covers ChoppyPC.

Two kinds of reader use this file. If someone cloned this repository and asked you to set it up on
their own computer, read [Setting it up for a new person](#setting-it-up-for-a-new-person) and
ignore every section that names ChoppyMini or ChoppyPC: those are the author's two machines, and
their names, addresses and paths do not exist for anyone else. If you maintain the author's
installations, the rest applies.

## Setting it up for a new person

`docs/getting-started.md` is the procedure; follow it rather than improvising. What an agent has to
get right:

1. **Find out what they have before running anything.** Ask, or check:
   - the desktop: `systemctl --user show-environment | grep -E 'XDG_SESSION_TYPE|XDG_CURRENT_DESKTOP'`.
     X11 and KDE Plasma on Wayland work. GNOME or anything else on Wayland does not: say so, and that
     logging in with an Xorg session is the way round it. Do not try to make it work.
   - Tailscale: `command -v tailscale && tailscale status`. **Tailscale is optional.** Never tell
     someone to create a Tailscale account, install Tailscale, or sign in, just to use this.
2. **Choose the way in with them:**
   - They already use Tailscale → `scripts/install.sh`. It asks which of their devices may connect.
   - No Tailscale, or they prefer not to → `scripts/install.sh --no-tailscale`. The page then lives
     at `http://localhost:3590` on that computer, and other devices reach it with
     `ssh -N -L 3590:127.0.0.1:3590 user@computer`, then `http://localhost:3590/` in the browser.
     This needs an SSH server on the computer and a way to SSH into it (home network or their VPN).
   - `scripts/install.sh --check-only` (add `--no-tailscale` as chosen) lists what is missing first.
3. **Leave to the person, always:**
   - Anything with `sudo`. The installer prints the exact command; they run it. Do not run it.
   - The desktop password. They type it at the installer's prompt, in their own terminal. Do not
     choose it, read it, pass it on a command line, or ask them to tell you. Tell them only the first
     8 characters count.
   - KDE's "allow remote control" dialog on the computer's screen.
   - Which devices are allowed (Tailscale), and who has SSH access (no Tailscale).
4. **Never make it reachable in a way the installer does not.** No port-forward on a router, no
   firewall rule opening 3590, no `listen.host` other than loopback, no nginx/Caddy/Cloudflare/ngrok in
   front, no Tailscale Funnel, no `tailscale serve` for an installation made with `--no-tailscale`.
   If they want it from outside their home network without Tailscale, the answer is SSH over a VPN
   they already have, or installing with Tailscale; say that plainly instead of building something.
5. **Finish with `scripts/check.sh`** and give them its last lines: the address to open, and without
   Tailscale the tunnel command with their real user and host filled in.
6. **If it fails,** use the table at the end of `docs/getting-started.md` and `scripts/check.sh`
   before reading code. `journalctl --user -u choppyremote-gateway -n 30` shows refusals with a
   reason code; `docs/operations.md` explains each code.

Tell the person honestly what the no-Tailscale installation protects: SSH is the first lock, the
desktop password the second, and other user accounts on either computer can reach the password
prompt (`docs/security.md`, "Without Tailscale: local access").

## Where things are

- Source of truth: this repository on ChoppyPC. Build and test here. ChoppyMini only receives finished files.
- `gateway/` Node gateway. `stream/` broadcast relay (`docs/broadcast.md`). `web/` frontend, `web/viewer/` the public watch page. `deploy/` units, example config, password script. `launcher/` ChoppyPC launcher
  and the app window's Firefox profile settings (re-run `launcher/install.sh <address>` after changing them).
- Deploy with `scripts/deploy.sh` (needs a clean Git tree). Roll back with `scripts/deploy.sh --rollback`.
- On ChoppyMini the service directory is `~/services/web/choppyremote`; follow `/home/choppymini/AGENTS.md` there.
- ChoppyRemote on ChoppyPC (ChoppyPC's own KDE Wayland desktop, krfb) is installed here with `scripts/install-choppypc.sh`; its files are in
  `deploy/choppypc/` and `docs/choppypc.md`. It runs a patched krfb (`scripts/build-krfb.sh`, cursor patch `deploy/choppypc/krfb-choppypc.patch`);
  the installer rebuilds it after Arch updates. Never patch or replace the system krfb.

## Do not weaken these

- The gateway binds loopback only and bridges to one fixed unix socket. No host or port may come from a request.
- Every request except `/healthz` and `/favicon.svg` needs an allowed Tailscale login and device; `/ws` also needs the exact Origin.
- Local access (`"access": "local"`, installed with `--no-tailscale`) replaces the Tailscale identity with three checks that stay
  as strict as they are: the exact `http://localhost:PORT` Host, a loopback peer, and no proxy or forwarding header. It never mixes
  with `allowedLogins`, `allowedNodes`, `computers` or `devIdentity`. Do not add other host names, other bind addresses, or trust
  in a forwarded header to it. `test/unit/local-access.test.mjs` holds these.
- Cross-origin reads (CORS) only for `/healthz` and `/api/status`, only for the exact origins in `computers`, never `*`, never with credentials.
- Keep the wrong-password lockout in front of the desktop server; do not raise its limits without the owner.
- x11vnc gets no TCP listener: keep `-rfbport 0 -rfbportv6 0` and `RestrictAddressFamilies=AF_UNIX`. Do not add `-localhost`; it rejects unix-socket clients.
- krfb (ChoppyPC) always listens on every interface, so its unit keeps `PrivateNetwork=yes`; socat is the only way in. Never run ChoppyPC's private krfb settings outside that unit. See `docs/choppypc.md`.
- Never enable Tailscale Funnel, automatic login, or a passwordless VNC server. Never touch other Serve routes.
  The one exception, asked for by the owner on 2026-11-27: the **broadcast relay** (`stream/`, `docs/broadcast.md`)
  turns Funnel on for its own port only while the owner runs a broadcast. It is a separate process that cannot
  reach the VNC socket, and viewers are receive-only. Never route Funnel to the gateway, never give the relay a
  path to the desktop, and never let a viewer message do anything but join, answer, send ICE candidates, or report a
  pointer position or ink stroke that is only drawn (watch pages, the owner page, and the click-through on-screen
  overlay in `overlay/`). Nothing a viewer sends may ever become input on the desktop.
- Never put a reverse proxy or a tunnel service in front of the gateway, in either mode.
- The launcher's Firefox profile skips Firefox's screen and microphone question
  (`media.navigator.permission.disabled`, for Broadcast in a window without a toolbar). That profile must only ever
  open the owner's ChoppyRemote pages: never add links, navigation or a way to browse elsewhere in it.
- No password, token, e-mail address or clipboard text in the repository, bundles, URLs, logs or `localStorage`.
- `devIdentity` in the gateway configuration is for localhost tests only, and still passes the allowlists; configuration validation enforces that.
- Changing an allowlist (`allowedNodes`, `allowedLogins`) is the owner's decision. Record it in the change ledger on ChoppyMini.

## Checks before a deploy

```bash
npm test                              # gateway: configuration, access decision, HTTP and WebSocket rules
npm run build && npm run test:e2e     # Chromium and Firefox against the fake VNC server
```

`test/e2e/broadcast.test.mjs` runs Broadcast in Firefox with a canvas in place of the screen picker.

Add or adjust a test with every behaviour change. The fake server in `test/support/fake-rfb.mjs`
records what reached "the desktop"; assert on that, not on what the page drew.

Passwords are typed by the owner. Do not read `initial-password.txt` or krfb's `krfbrc` password, or
enter a VNC password on the owner's behalf; use the fake server for anything that needs a signed-in
session. Approving KDE's screen-sharing dialog on ChoppyPC is also the owner's.

## Checking on the real machines

- `scripts/x11vnc-keytest.py` and `scripts/x11vnc-latency.py` run on ChoppyMini against a throwaway,
  socket-only x11vnc. They show a window and type or move the pointer on the real desktop: only when
  nobody is working there.
- The agent cannot see ChoppyPC's screen. Render Firefox headless with a temporary copy of
  `launcher/firefox-profile/` to check the app window; never open windows on the owner's desktop.
  Do not inject input into ChoppyPC's krfb while the owner may be using it.
- On ChoppyPC, `pgrep -f` can match the calling shell's own command line; use `pgrep -x krfb`.
- After an Arch update, `scripts/build-krfb.sh --check` tells whether the patched krfb is stale;
  `scripts/install-choppypc.sh` rebuilds it.
- On ChoppyMini, run `service-change start` before editing or deploying. It cannot finish a change
  whose source already advanced.

## Style

- All visual values come from `web/styles/tokens.css`. Add a role there before using a new value.
- Plain modules, descriptive names, comments that explain intent and safety limits.
- Commit as the repository's configured identity. No AI attribution lines.
