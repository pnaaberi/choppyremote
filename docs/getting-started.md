# Getting started

ChoppyRemote lets you see and control a Linux computer's desktop from a browser on your other devices
(laptop, phone, tablet, Steam Deck). It shares the desktop that is already running on the computer's
screen; it does not create a second one. Nothing is open to the internet.

There are two ways to reach it. Choose one per computer:

| | With Tailscale (default) | Without Tailscale |
|---|---|---|
| How devices reach it | Your tailnet, at an `https://…ts.net:3590` address | An SSH tunnel to the computer, at `http://localhost:3590` |
| Who gets in | Your Tailscale account on the devices you list, then the desktop password | Whoever can log in to the computer over SSH, then the desktop password |
| Best for | Phones, tablets, several computers, the computer chooser | No Tailscale account; a laptop or desktop that already uses SSH |
| Install with | `scripts/install.sh` | `scripts/install.sh --no-tailscale` |

Tailscale is not required. If you do not have it, skip to [Without Tailscale](#without-tailscale).

This page takes you from nothing to a working connection, in about 15 minutes per computer.

## What you need

- **The computer to control:** Linux with systemd, and one of:
  - an **X11 desktop** (Cinnamon, MATE, Xfce, KDE or GNOME on X11, …), shared with x11vnc;
  - **KDE Plasma on Wayland**, shared with KDE's own Desktop Sharing (krfb).

  GNOME on Wayland is not supported; choose "GNOME on Xorg" on the login screen instead.
- **Tailscale** on that computer and on every device you will connect from, all signed in to your
  account. In the [Tailscale admin console](https://login.tailscale.com/admin/dns), turn on
  **MagicDNS** and **HTTPS certificates** (DNS page). Not needed for
  [Without Tailscale](#without-tailscale), which needs an **SSH server** on the computer instead.
- **Node 22 or newer, git, curl, rsync and python3** on the computer to control. The installer tells
  you if any is missing.
- **A browser** on the viewing device: Firefox, Chrome, Safari or Edge.

## 1. Install on the computer to control

Log in to its desktop at the computer, then, in a terminal on it (or over SSH):

```bash
git clone <this repository> choppyremote
cd choppyremote
scripts/install.sh
```

The installer:

1. **Checks** everything above and lists what is missing with the exact command to fix it, for
   example `sudo tailscale set --operator=$USER` (lets Tailscale publish a port as you) or
   `sudo apt install x11vnc`. It never runs sudo itself. Fix those, and run it again.
2. **Asks** for a name for this computer and **which of your devices may connect**. It lists your
   own devices on the tailnet; type their numbers. Only those devices get in.
3. **Asks for a desktop password**, the second lock after the device list. Use plain ASCII; only the
   first 8 characters count.
4. **Installs** two small services under your user (no root) and publishes one HTTPS port, 3590,
   to your tailnet only.
5. **On KDE:** a dialog appears on the computer's screen asking to allow remote control. Choose the
   screen, keep "remember" ticked, and allow it. This is needed once.
6. **Checks** the result and prints the address, for example `https://den-pc.your-tailnet.ts.net:3590/`.

## 2. Connect

On an allowed device, open the address in a browser and enter the desktop password. On a phone or the
Steam Deck, add the page to the home screen for a full-screen view.

The [user guide](user-guide.md) explains every control: Fit, 1:1 and zoom, touch as a touchpad, the
cursor choices, special keys and the clipboard.

## Without Tailscale

Use this when you have no Tailscale account or do not want one. The computer then answers only to
itself, and other devices reach it through an SSH tunnel: an encrypted connection that makes the
computer's port 3590 appear as port 3590 on the device you are sitting at.

**1. On the computer to control**, logged in to its desktop:

```bash
git clone <this repository> choppyremote
cd choppyremote
scripts/install.sh --no-tailscale
```

It checks the same things as above except Tailscale, asks for a name and a desktop password, and
installs the same two services. It does not ask for devices: there is no device list in this mode.
If it notes that no SSH server is running, install and start one (`sudo apt install openssh-server`,
or `sudo pacman -S openssh` and `sudo systemctl enable --now sshd`).

**2. On the device you connect from**, open the tunnel and leave that terminal open:

```bash
ssh -N -L 3590:127.0.0.1:3590 you@the-computer
```

`you@the-computer` is whatever you already use to SSH into it: a name or address on your home
network, or on any VPN you use. Keep 3590 on both sides; the page is refused on any other port or name.

**3. In that device's browser**, open `http://localhost:3590/` and enter the desktop password.

Good to know in this mode:

- **SSH is the first lock.** Anyone who can log in to the computer over SSH as you can open the
  tunnel. Use SSH keys rather than a password, and do not forward SSH from the internet for this.
- **Do not put it behind a web proxy or open a port for it.** The gateway refuses requests that
  arrive through a proxy (nginx, Caddy, a tunnel service, Tailscale Serve), on purpose: behind the
  first lock there is only the 8-character desktop password. To publish it to more devices, use the
  Tailscale installation.
- **Phones and tablets** need an SSH app that can forward a local port (many can). Tailscale is
  simpler there.
- **No computer chooser.** Each computer is its own tunnel; use a different terminal per computer,
  one at a time, since both use port 3590.
- **Switching later.** `scripts/uninstall.sh --purge`, then `scripts/install.sh` (with Tailscale).
  The desktop password is set again.

`scripts/check.sh` works in this mode too and prints the tunnel command.

## 3. Add another computer (optional)

Run the installer on the second computer too. To pick either computer from one page, list both under
`computers` in each computer's `~/.config/choppyremote/config.json`:

```json
"computers": [
  { "name": "Den PC", "origin": "https://den-pc.your-tailnet.ts.net:3590", "node": "den-pc" },
  { "name": "Office", "origin": "https://office.your-tailnet.ts.net:3590", "node": "office" }
]
```

`node` is the computer's Tailscale device name. Then `systemctl --user restart choppyremote-gateway`
on each. Opening either address now starts at **Choose a computer**.

## Everyday use

| To | Run on the controlled computer |
|---|---|
| See whether everything works, and what to fix | `scripts/check.sh` |
| Update to a newer version | `git pull && scripts/install.sh` |
| Change the desktop password | X11: `deploy/set-password.sh` · KDE: `deploy/choppypc/set-password.sh` |
| Allow another device | add its name to `allowedNodes` in `~/.config/choppyremote/config.json`, then `systemctl --user restart choppyremote-gateway` |
| Turn remote access off for now | `systemctl --user stop choppyremote-gateway` |
| Go back to the previous version | `scripts/install-x11.sh --rollback` or `scripts/install-kde.sh --rollback` |
| Remove it | `scripts/uninstall.sh` (`--purge` also removes the settings and password) |

## If it does not work

Run `scripts/check.sh` on the controlled computer first. Common answers:

| Symptom | Cause | Fix |
|---|---|---|
| The page does not load at all | The viewing device is not on Tailscale, or the computer is off or asleep | Connect Tailscale on the device; wake the computer |
| Without Tailscale: the page does not load | The SSH tunnel is not open, or was opened with another port | Run the `ssh -N -L 3590:127.0.0.1:3590 …` command again and leave it open |
| Without Tailscale: "This browser is not allowed", reason `wrong-host` or `proxied` | The page was opened at another name or port, or through a proxy | Open exactly `http://localhost:3590/` through the tunnel |
| "This device is not authorized" | The device is not in `allowedNodes` | Add it (see above) |
| "The remote-desktop service is not available" | Nobody is logged in to the desktop at the computer, or (KDE) the remote-control permission was not given | Log in at the computer; on KDE allow the dialog |
| "That password was not accepted" | Wrong password | Type it again; after 5 wrong tries the device is locked out for 15 minutes |
| `tailscale serve` refused | Serve is not allowed for your user, or HTTPS certificates are off | `sudo tailscale set --operator=$USER`; turn on HTTPS in the admin console |

## Good to know

- **It is the real screen.** Anyone at the computer sees what you do, and the lock screen is not
  bypassed.
- **After a reboot**, someone has to log in at the computer once before it can be controlled.
  Automatic login is deliberately not set up.
- **Security.** Only your Tailscale account on the devices you listed gets in (without Tailscale:
  whoever can SSH into the computer), then the password, with a lockout after repeated wrong
  passwords. Nothing listens on the local network or the internet.
  Details: [Security](security.md).
- **Sleep.** A sleeping computer cannot be woken from here.
- **No audio and no file transfer.**
