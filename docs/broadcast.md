# Broadcast: a read-only watch link

Broadcast shows one screen or window, and the owner's microphone, to people **outside** the tailnet,
for example to show charts to a friend. They open a link in any browser, see the screen full size and
hear the owner talk. They cannot control anything: there is no path from the watch page to the desktop.

**Broadcasting needs no remote control.** It shares a screen of the computer the browser runs on.
Sitting at ChoppyPC: open **ChoppyRemote Broadcast** from the application menu (or right-click
ChoppyRemote → *Broadcast this computer*, or `choppyremote --broadcast`). That window opens straight to
the Broadcast panel and never connects to a desktop, even after a reload. In the computer chooser, the
row of the computer you are using says "This device" and offers **Broadcast**.

The owner controls everything from the ChoppyRemote page: the **Broadcast** button (toolbar, next to
Settings) opens a panel to start and stop, pick or change the screen or window, turn the microphone on
and off, copy the link, replace it, stop new viewers joining, and remove anyone watching.

## How it fits together

```text
Owner's browser (ChoppyRemote page)                 Viewer's browser (anywhere)
  screen: getDisplayMedia ─┐                          watch page (stream-public/)
  microphone: getUserMedia ┼── WebRTC, send-only ───▶ receive-only video + audio
                           │   (direct, through home routers via STUN)
  /broadcast WebSocket     │                                   ▲
      │ tailnet, identity + Origin checked by the gateway      │ /live WebSocket: join with the
      ▼                                                        │ link's secret, then offer/answer/ICE
  gateway ── unix socket ──▶ broadcast relay (choppyremote-stream.service)
                              owner socket   %t/choppyremote-broadcast/owner.sock
                              public socket  %t/choppyremote-broadcast/public.sock ◀── Funnel :10000, only while live
```

- **The relay is its own process** (`stream/`, built to `dist/stream.mjs`), boxed in because it faces
  the internet: no network of its own (`PrivateNetwork=yes`, unix sockets only, which is why Funnel
  proxies to a unix socket), of the home directory only its release and `stream.json`, of
  `/run/user/UID` only its own socket directory (no session bus, systemd manager, Wayland, PipeWire or
  VNC socket), and a system-call filter. It never opens the VNC socket and has no setting that could
  name it. The gateway
  keeps every rule it had; `/broadcast` passes the same identity and Origin checks as `/ws` and is
  bridged, text messages only, to the relay's owner socket. A page that stops answering pings for
  25 seconds (a laptop asleep) is cut off, which ends the broadcast.
- **Media does not pass through the relay.** The owner's browser sends to each viewer directly over
  WebRTC. The relay forwards only signalling (offer, answer, ICE candidates), checks their shape and
  size, and tags them with the viewer they belong to. A viewer may send only `join`, `answer` and `ice`;
  anything else closes its connection.
- **Funnel is on only while a broadcast runs.** Start runs `tailscale funnel --bg --yes --https=10000
  unix:%t/choppyremote-broadcast/public.sock`; Stop, the owner page closing or going silent, or the
  relay starting or stopping runs `tailscale funnel --https=10000 off`. A failed "off" is retried every
  30 seconds until it works. No other Serve or Funnel route is touched.
- **Viewers learn no tailnet address.** The owner page sends viewers its home-network (private IPv4)
  address, which a viewer on the same home network needs because most routers do not loop a
  connection to their own public address back, and the public address STUN found. Tailnet and any
  other addresses are left out, and the local address inside the public candidates is blanked.
- **Remove** disconnects someone, but the link still works for them; **New link** keeps them out.
- **The link** is `https://HOST:10000/#SECRET` (144 random bits). The secret is in the fragment, so
  browsers never send it in a request line, a referrer or a log; the watch page sends it inside the
  socket. It stays the same across Stop and Start until **New link** (which removes everyone) or a
  relay restart.
- **The broadcast ends when the owner page closes** or its connection drops. A second owner page takes
  over and the first is told.

## Pause, messages, cursors and ink

- **Pause screen** stops sending the screen to everyone (the video sender drops its track: no pixels
  leave the computer). Viewers see "The broadcaster has paused the screen sharing" on black and still
  hear the microphone. **Message to viewers** shows one line (200 characters) on that screen or as a
  banner over the picture; viewers who join later see both.
- **Viewers point and draw.** The watch page sends its pointer and pen strokes as fractions of the
  picture (at most 20 updates a second; beyond 60 a second they are dropped, malformed ones end the
  connection). A floating, draggable tool turns the pen on (`P`, `Esc` off); ink fades after about three
  seconds. Each viewer has a colour and their name next to the cursor.
- **On the owner's screen** `choppyremote-overlay.service` (`overlay/`, Python with PyQt6, run under
  XWayland) reads the relay's local `overlay.sock` and draws the same cursors and ink in a click-through,
  always-on-top window over the shared screen. It covers a screen only when a whole screen is shared and
  its size matches; a shared window gets no overlay. Being on the shared screen, the overlay is part of
  the picture, so the relay tells watch pages and they stop drawing each other's cursors and ink.
- **Let viewers point and draw** in the Broadcast panel turns all of it off: the relay drops the
  messages, the overlay clears, and the watch pages hide the tool.

## Picture quality and bandwidth

- **VP9 first.** The owner's page offers VP9, then AV1, VP8 and H.264 (Firefox sends H.264 at 720p at most);
  each viewer's browser takes the first it can play. Measured on a chart in Firefox: a still 1080p chart costs about 0.06 Mbit/s in VP9
  against 0.5 Mbit/s in VP8 (which also started at 720p), at the same quality. AV1 is smaller still but
  older Macs and iPhones cannot play it, and Firefox sends a 4K screen at a lower size in AV1.
- **Resolution before frame rate.** The capture asks for text detail (`contentHint 'detail'`) and the
  sender for `maintain-resolution`: on a weak connection the picture gets choppier, never blurrier.
  Up to 30 frames a second and 8 Mbit/s per viewer; a still screen sends almost nothing.
- **What each viewer gets** shows in the viewer list: codec, picture size and current bitrate, for
  example `Watching · VP9 · 1920×1080 · 0.1 Mbit/s`.
- A 4K screen reaches Firefox viewers at about 2364×1330: Firefox announces that limit (`max-fs`) for
  what it receives. Chrome and Safari announce no such limit.

## Limits

- **Every viewer is a separate upload** from the owner's computer (well under 1 Mbit/s for a still
  chart, a few Mbit/s while it scrolls or pans). `maxViewers` (default 5, at most 20) sets the cap.
- **Direct connections only (STUN, no relay server).** Most home and phone networks work. Some company
  networks and carrier NATs block direct WebRTC; the watch page then says it could not connect, and
  the owner's list shows "Could not connect". A TURN server in `iceServers` fixes that; none is set up.
- **The STUN server** (`stun.cloudflare.com` by default) sees the public IP addresses of the owner and
  the viewers, nothing else. Each side also learns the other's public IP address, as in any video call.
- The link reveals this machine's tailnet host name (`HOST.TAILNET.ts.net`), as every Funnel address does.
- The screen picker is the browser's own (on KDE, the portal's dialog). Capturing the ChoppyRemote
  window itself while it shows another computer works too.

## Install, update, remove

```bash
scripts/install-choppypc.sh        # or install-kde.sh / install-x11.sh: installs the release with the relay
scripts/install-broadcast.sh       # the relay unit, ~/.config/choppyremote/stream.json, "broadcast" in config.json
scripts/install-broadcast.sh --remove
```

**Broadcast from another computer's page.** The ChoppyPC launcher's app window shows ChoppyMini's page.
To give that page the Broadcast button, mark the computer that runs the relay in ChoppyMini's
`config.json`: `{"name": "ChoppyPC", "origin": "https://…:3590", "node": "choppypc-1", "broadcast": true}`
under `computers`, then restart its gateway. The page then uses ChoppyPC's `/broadcast`, which accepts
the exact page origins of the other listed computers (only there; `/ws` still takes only its own page).
The screen shared is always the one of the computer the browser runs on.

`stream.json` (example: `deploy/stream.example.json`) is created once. Funnel must be allowed for the
machine in the tailnet policy (`funnel` node attribute) and the user must be Tailscale's operator.

## When something is wrong

- `journalctl --user -u choppyremote-stream -n 30`: `broadcast-started`, `viewer-joined id=…`,
  `funnel on port=10000 result=on` or `result=error message=…`, refusals with a reason code
  (`bad-link`, `not-live`, `full`, `closed`, `wrong-origin`).
- `tailscale funnel status` shows port 10000 only while live.
- The owner page says "The broadcast service is not running on this computer": the gateway could not
  reach the owner socket; `systemctl --user status choppyremote-stream`.
- Close codes the watch page explains: 4401 link replaced, 4403 removed, 4404 not live, 4409 full,
  4410 ended, 4423 closed to new viewers, 4400 protocol. Wrong links are refused one by one and
  logged (`refuse code=bad-link`); there is no shared guess limit, which a stranger could use to lock
  friends out, and a 144-bit secret needs none.
