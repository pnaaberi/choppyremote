# Security

What protects the desktops of ChoppyMini and ChoppyPC, what each check actually verifies, and what is
outside the model. Both run the same gateway with the same checks; ChoppyPC's desktop server has its
own confinement (below). Statements marked *verified* were tested; see the [test report](test-report.md).

## What is being protected

A remote-desktop connection gives full control of a logged-in desktop that holds credentials for the
services the machine runs. ChoppyMini's desktop never locks by itself (its idle delay is 0), so getting
a connection means getting an unlocked session. ChoppyPC is the owner's workstation, with everything
that implies.

## Checks, outermost first

| # | Check | Enforced by | What it stops |
|---|---|---|---|
| 1 | Tailnet only, HTTPS | Tailscale Serve on port 3590 on each computer; no Funnel for that port | Anything not on the tailnet. *Verified:* the port is closed on ChoppyMini's LAN address; on ChoppyPC only Serve's tailnet listener has it. |
| 2 | Loopback gateway | `config.mjs` rejects any bind address other than `127.0.0.1` or `::1` | A configuration mistake exposing the gateway directly. |
| 3 | No TCP for VNC | ChoppyMini: x11vnc started with `-rfbport 0 -rfbportv6 0`; unit has `RestrictAddressFamilies=AF_UNIX`. ChoppyPC: krfb in a private network namespace (below) | Any network path to the VNC server. *Verified:* no listener on ChoppyMini; on ChoppyPC port 5900 is refused from ChoppyMini and absent on the host. |
| 4 | Private socket | `/run/user/1000/choppyremote/` and `/run/user/1000/choppyremote/` are mode 700 | Other local users reaching VNC. |
| 5 | Serve address only | `Host` must equal the configured address | Requests that did not come through Serve. *Verified.* |
| 6 | Account allowlist | `Tailscale-User-Login` header, added by Serve, must be in `allowedLogins` | Other tailnet members. Tagged and shared devices carry no login and are refused. |
| 7 | Device allowlist | The caller's tailnet address (`X-Forwarded-For`, set by Serve) is looked up with `tailscaled`'s local whois; the device must be untagged, owned by the same login, and in `allowedNodes` | The owner's other devices, and a login header that does not match the calling device. *Verified:* ChoppyMini's own device is refused. |
| 8 | Exact Origin | `/ws` requires `Origin` equal to this computer's page address; the other computer's page may only read the status (see [The computer chooser](#the-computer-chooser)) | A page on another site opening the desktop from an allowed browser. Not CORS: the upgrade itself is refused. *Verified.* |
| 9 | Fixed target | The gateway connects only to the socket path in its configuration | Use of the gateway as a proxy to other hosts or ports. |
| 10 | Rate and session limits | 20 new connections per device per minute; 3 viewers | Password guessing through an allowed device; leaked connections. |
| 11 | VNC password | x11vnc `-rfbauth` (krfb's unattended password on ChoppyPC); challenge and response | Use of an allowed browser by someone who does not know the password. |
| 12 | Wrong-password lockout | `lockout.mjs` reads each login's security result as it passes through the bridge. 5 wrong passwords from one device within 15 minutes lock that device for 15 minutes, doubling with each further lock up to 24 hours. A correct password clears it. | Guessing the 8-character VNC password from an allowed device, which the rate limit alone would allow thousands of times a day. Locks are per device and kept in memory, so restarting the gateway clears them. |

Checks 5 to 9 fail closed: if the whois lookup errors, the request is denied.

There are no state-changing HTTP endpoints. Only `GET` and `HEAD` exist; everything else is 405.
`/healthz` and `/favicon.svg` answer without identity and reveal only the service name and version.

## Without Tailscale: local access

An installation made with `scripts/install.sh --no-tailscale` has `"access": "local"` in its
configuration. Checks 1 and 5 to 7 above are replaced; the rest are unchanged.

| Replaces | Check | Enforced by | What it stops |
|---|---|---|---|
| 1 | Loopback only, reached through SSH | The gateway still binds `127.0.0.1` only (check 2), and nothing publishes the port. Another device gets to it through `ssh -L`, so the SSH login is the first lock | Anything that cannot log in to the computer over SSH |
| 5 | Exact address | `Host` must equal the configured `http://localhost:3590` address; configuration validation accepts only a plain-http localhost origin in this mode | DNS rebinding: a hostile site pointing its own name at 127.0.0.1 in the viewer's browser |
| 6, 7 | Direct connections only | The peer address must be loopback, and the request must carry none of `Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-IP` or `Tailscale-User-Login` | A reverse proxy, a tunnel service or Tailscale Serve publishing the desktop with only the VNC password in front of it. Fails closed |

There is no account or device allowlist in this mode: every caller is the identity `local`, and
`allowedLogins`, `allowedNodes`, `computers` and `devIdentity` are refused in the configuration, so
the two modes cannot be half-mixed. The exact Origin check on `/ws` (8), the fixed target (9), the
limits (10), the VNC password (11) and the lockout (12) apply as before. The lockout counts all
callers as one device, so five wrong passwords lock everyone out for the lock period.

What this mode does not protect, beyond the list below:

- **Other accounts on either computer.** Any local user on the controlled computer, or on the
  viewing device while the tunnel is open, can connect to the loopback port and gets as far as the
  desktop password. With Tailscale, a local user would have to forge the Serve headers; here there is
  nothing to forge. Use it on computers whose other local users you trust.
- **The proxy check is a guard against mistakes, not against the owner.** A proxy configured to
  strip its own headers and rewrite `Host` defeats it. Do not do that; use Tailscale access to reach
  it from more places.
- **SSH itself.** A weak SSH password or an SSH port open to the internet is now the front door.

## Where secrets are

| Secret | Location | Never in |
|---|---|---|
| VNC password, ChoppyMini | `~/.local/share/choppyremote/vnc.passwd` (mode 600); the page's memory while a window is open | the repository, the bundles, URLs, logs, `localStorage`, the gateway process |
| VNC password, ChoppyPC | `~/.local/share/choppyremote/krfb/config/krfbrc` (mode 600, krfb's reversible "obscured" form); the page's memory while a window is open | the same |
| Initial readable copy (ChoppyMini) | `initial-password.txt` (mode 600) until deleted; deleted by the owner on 11 November 2026 | |
| Allowlists | `~/.config/choppyremote/config.json` and `~/.config/choppyremote/config.json` (mode 600) | the repository (the example files have placeholders) |

The password is not sent over the connection: the browser answers a challenge from x11vnc. The gateway
relays bytes and never sees it. When a second window takes over, the password passes between two
windows of the same origin in memory.

`localStorage` holds display preferences only: display mode, zoom level, view-only, connect on open,
touchpad mode, cursor choice.

## The computer chooser

Each gateway answers `/healthz` and `/api/status` to pages of the other configured computers with
`Access-Control-Allow-Origin` set to that exact origin, never `*`, and never with credentials. Nothing
else is shared: not the page, not `/ws`. The `/ws` upgrade still requires this computer's own origin.
The status read goes through the same Tailscale identity and allowlist checks as any other request, so
a device that is not allowed gets the same 403, which the chooser shows as "Not allowed from this
device". The Content-Security-Policy `connect-src` names the peers' origins and nothing more.

The localhost test identity (`devIdentity`) is now checked against the allowlists too, like a real one.

## Response headers

`Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:;
connect-src 'self' wss://<host>:3590; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, plus
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
`Cross-Origin-Resource-Policy: same-origin`. There are no inline scripts or styles and no third-party requests.

## The launcher link

"Open in separate window" can follow a `choppyremote:open` link, which the desktop hands to the
launcher. Any site can ask a browser to follow such a link, and the browser asks the user first. The
launcher ignores whatever the link contains and only ever opens the address stored in
`~/.config/choppyremote/url`, so the worst a hostile page can do is open the ChoppyRemote
password prompt.

The app window's Firefox profile is separate from the normal one: its own cookies, history and
password store. It hides the address bar, which is acceptable only because the launcher opens a
single fixed address in it.

## Service confinement

Both units set `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=read-only`, `UMask=0077` and a
memory limit. The gateway also has `PrivateTmp`, `PrivateDevices` and may use only `AF_INET` and
`AF_UNIX`. x11vnc may use only `AF_UNIX`.

## ChoppyPC: krfb in a private network namespace

ChoppyRemote on ChoppyPC ([details](choppypc.md)) uses the same gateway and the same checks. Its desktop
server, krfb, always listens on `0.0.0.0:5900` and `[::]:5900`, so its flags cannot be trusted to
keep it private. The unit runs it with `PrivateNetwork=yes` and `PrivateUsers=yes`. Inside, the only
interface is a private loopback, and the port is reachable from nowhere outside the unit: not the
LAN, the tailnet, or ChoppyPC's own loopback. socat in the same unit is the only way in, through a
unix socket in a `0700` runtime directory, which is the same model as x11vnc's.

- krfb's settings for this instance are private (`~/.local/share/choppyremote/krfb/`, mode 700).
  They turn off the DNS-SD announcement and KWallet, and turn on unattended access. Desktop Sharing
  started from the menu uses `~/.config/krfbrc`, where unattended access stays off, so starting it
  by hand does not open the password-only path to the network.
- The password is stored in krfb's reversible "obscured" form in a mode-600 file. That is equivalent
  to x11vnc's `vnc.passwd`. It is the second lock behind the Tailscale allowlist.
- KDE's portal asks at the PC, once, before krfb may see or control the screen, and remembers the
  answer for this program. Revoking it in System Settings stops remote control until it is allowed
  again at the PC.

## What is not protected

- **Processes running as the desktop user (`choppymini` on ChoppyMini, `choppy` on ChoppyPC).** They can open the VNC socket, the loopback port,
  and forge the headers checks 5 to 7 rely on. They can also drive the desktop directly, so this adds nothing.
- **A weak second lock.** VNC authentication uses DES and the first 8 characters of the password. It
  matters only after checks 1 to 10 have passed.
- **The password manager.** If you let the browser save the password, it is as safe as that store.
- **Someone at ChoppyPC with your session unlocked** who knows the password, or finds it saved.
- **An allowed device in someone else's hands.** The MacBook, the iPhone and the Steam Deck are on
  both allowlists. Someone with one of them, unlocked and on the tailnet, gets as far as the password;
  the lockout then limits guessing. A password saved in that device's browser removes the second lock.
- **Tailnet policy.** Nothing in the tailnet policy was read or changed. Whether other tailnet members
  can reach port 3590 at the network level depends on it; they are refused by checks 6 and 7 either way.
- **The screen itself.** Anyone at the machine's monitor sees the session.

## During setup

While testing x11vnc options on 10 November 2026, it ran three times for 6 to 12 seconds each with a
TCP listener on `[::]:5900`, protected by a random throwaway password. "-rfbport 0" alone does not
disable the IPv6 listener in x11vnc 0.9.16. The deployed unit cannot open a TCP socket.

## Optional: restrict the port in the tailnet policy

Not applied. A rule of this shape limits port 3590 to the owner's own devices inside Tailscale:

```jsonc
// tailnet policy file, "grants" section
{ "src": ["autogroup:owner"], "dst": ["choppymini"], "ip": ["tcp:3590"] }
```

It has an effect only if no broader rule also allows the port, so it belongs in a review of the whole
policy, not a paste.

## Changing the model safely

- Add devices or accounts only in `config.json`. Do not loosen the checks in code.
- Local access (`"access": "local"`) stays loopback-only, localhost-origin-only and proxy-refusing. Do
  not add a way to bind another address, accept another host name, or trust a forwarded header in it.
- Never add `-nopw`, a TCP port or `-localhost` to the x11vnc unit (`-localhost` also blocks the unix socket).
- Never enable Funnel for port 3590.
- `devIdentity` in the configuration replaces the Tailscale identity for automated tests; it still has
  to pass the allowlists. Validation accepts it only with a `localhost` origin.
- On ChoppyPC, never run ChoppyPC's private krfb settings outside its unit: the network namespace is
  what keeps krfb's port private. Never patch or replace the system krfb.
