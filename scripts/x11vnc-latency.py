#!/usr/bin/env python3
"""Measures how quickly x11vnc on this machine answers input with a screen update.

Run on ChoppyMini. For one set of x11vnc options it starts a throwaway x11vnc
on a private unix socket (no TCP, no password, same-user only), opens a small
two-button dialog on the desktop, and then, as a VNC client asking for the
same encodings noVNC does:

  - presses Tab, which moves the focus ring between the buttons, and
  - moves the pointer from one button to the other, which changes the hover
    highlight,

timing each from "event sent" to "first byte of the next screen update".
That is the server's share of the delay: input, the application's redraw,
x11vnc noticing the change, encoding, and sending. The network and the
browser are not included.

    scripts/x11vnc-latency.py --label current -- -xkb -repeat
    scripts/x11vnc-latency.py --label fast    -- -xkb -repeat -wait 10 -defer 10

It moves the real pointer and shows a window for about 40 seconds, so do not
run it while someone is working on the desktop.
"""
import argparse
import math
import os
import random
import socket
import statistics
import struct
import subprocess
import threading
import time

UID = os.getuid()
RUNTIME = f"/run/user/{UID}/cmr-latency"
SOCKET = f"{RUNTIME}/vnc.sock"
UNIT = "cmr-latency"
TITLE = "ChoppyRemote latency test"
TAB = 0xFF09

# What noVNC asks for: CopyRect, Tight, ZRLE, Hextile, RRE, Raw, JPEG quality
# and compression level, LastRect and a client-side cursor.
def encodings(quality, compression, client_cursor=True):
    wanted = [1, 7, 16, 5, 2, 0, -32 + quality, -256 + compression, -224]
    # Without the client-side cursor, x11vnc paints the pointer into the
    # picture itself. A pointer move then changes the screen with no
    # application or window manager involved, which isolates x11vnc's own delay.
    return wanted + [-239] if client_cursor else wanted


class Client:
    def __init__(self, quality, compression, client_cursor=True):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(5)
        self.sock.connect(SOCKET)
        self.sock.recv(12)
        self.sock.sendall(b"RFB 003.008\n")
        count = self.sock.recv(1)[0]
        assert 1 in self.sock.recv(count), "throwaway server should offer security type None"
        self.sock.sendall(b"\x01")
        assert self.sock.recv(4) == b"\x00\x00\x00\x00"
        self.sock.sendall(b"\x01")
        init = self.sock.recv(24)
        self.width, self.height = struct.unpack(">HH", init[:4])
        name_length = struct.unpack(">I", init[20:24])[0]
        self.sock.recv(name_length)
        wanted = encodings(quality, compression, client_cursor)
        self.sock.sendall(struct.pack(">BBH", 2, 0, len(wanted)) + b"".join(struct.pack(">i", e) for e in wanted))
        self.sock.settimeout(None)
        self.arrivals = []  # (time, bytes) for every chunk received
        self.bytes_in = 0
        self.lock = threading.Lock()
        self.running = True
        self.request(incremental=False)
        threading.Thread(target=self.read_loop, daemon=True).start()

    def request(self, incremental=True):
        self.sock.sendall(struct.pack(">BBHHHH", 3, 1 if incremental else 0, 0, 0, self.width, self.height))

    def read_loop(self):
        last_request = 0.0
        while self.running:
            try:
                data = self.sock.recv(1 << 16)
            except OSError:
                return
            if not data:
                return
            now = time.monotonic()
            with self.lock:
                self.arrivals.append(now)
                self.bytes_in += len(data)
            # Ask for the next update as a viewer does, but not once per chunk.
            if now - last_request > 0.004:
                last_request = now
                try:
                    self.request()
                except OSError:
                    return

    def last_arrival(self):
        with self.lock:
            return self.arrivals[-1] if self.arrivals else 0.0

    def first_arrival_after(self, mark, timeout):
        deadline = mark + timeout
        while time.monotonic() < deadline:
            with self.lock:
                later = [t for t in self.arrivals[-200:] if t > mark]
            if later:
                return later[0]
            time.sleep(0.0005)
        return None

    def wait_quiet(self, quiet=0.30, limit=4.0):
        start = time.monotonic()
        while time.monotonic() - start < limit:
            if time.monotonic() - self.last_arrival() > quiet:
                return True
            time.sleep(0.01)
        return False

    def key(self, keysym):
        self.sock.sendall(struct.pack(">BBHI", 4, 1, 0, keysym) + struct.pack(">BBHI", 4, 0, 0, keysym))

    def pointer(self, x, y, buttons=0):
        self.sock.sendall(struct.pack(">BBHH", 5, buttons, x, y))

    def arrivals_between(self, start, end):
        with self.lock:
            return [t for t in self.arrivals if start <= t <= end]

    def close(self):
        self.running = False
        self.sock.close()


def cpu_ns():
    out = subprocess.run(["systemctl", "--user", "show", UNIT, "-p", "CPUUsageNSec", "--value"],
                         capture_output=True, text=True).stdout.strip()
    return int(out) if out.isdigit() else 0


def summarize(samples):
    values = sorted(s * 1000 for s in samples if s is not None)
    missed = sum(1 for s in samples if s is None)
    if not values:
        return "no update seen"
    p90 = values[min(len(values) - 1, int(len(values) * 0.9))]
    text = f"median {statistics.median(values):5.1f} ms, 90% under {p90:5.1f} ms, range {values[0]:.0f}-{values[-1]:.0f} (n={len(values)}"
    return text + (f", {missed} without update)" if missed else ")")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--label", default="options")
    parser.add_argument("--samples", type=int, default=20)
    parser.add_argument("--quality", type=int, default=6, help="JPEG quality level the client asks for (0-9)")
    parser.add_argument("--compression", type=int, default=2, help="compression level the client asks for (0-9)")
    parser.add_argument("--server-cursor", action="store_true",
                        help="let x11vnc paint the pointer, to time x11vnc alone on pointer moves")
    parser.add_argument("x11vnc_args", nargs="*")
    args = parser.parse_args()

    env = dict(os.environ, DISPLAY=":0", XAUTHORITY=os.path.expanduser("~/.Xauthority"), LANG="C.UTF-8",
               XDG_RUNTIME_DIR=f"/run/user/{UID}")
    os.makedirs(RUNTIME, mode=0o700, exist_ok=True)
    subprocess.run(["systemctl", "--user", "stop", UNIT], stderr=subprocess.DEVNULL, env=env)
    subprocess.run(["systemctl", "--user", "reset-failed", UNIT], stderr=subprocess.DEVNULL, env=env)
    subprocess.run(
        ["systemd-run", "--user", "--quiet", "--collect", f"--unit={UNIT}", "-p", "RestrictAddressFamilies=AF_UNIX",
         "-p", "NoNewPrivileges=true", "-p", "TimeoutStopSec=3", "x11vnc", "-display", ":0", "-auth",
         env["XAUTHORITY"], "-nopw", "-rfbport", "0", "-rfbportv6", "0", "-no6", "-noipv6", "-unixsock", SOCKET,
         "-forever", "-shared", "-norc", "-nolookup", "-quiet", *args.x11vnc_args],
        check=True, env=env,
    )
    dialog = None
    client = None
    try:
        time.sleep(2.5)
        dialog = subprocess.Popen(
            ["zenity", "--question", f"--title={TITLE}", "--width=460", "--ok-label=Second button",
             "--cancel-label=First button", "--text=Measuring response time. This closes by itself."],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
        )
        time.sleep(1.5)
        window = subprocess.run(["xdotool", "search", "--name", TITLE], capture_output=True, text=True,
                                env=env).stdout.split()[-1]
        geometry = dict(line.split("=") for line in subprocess.run(
            ["xdotool", "getwindowgeometry", "--shell", window], capture_output=True, text=True,
            env=env).stdout.split() if "=" in line)
        # The window geometry includes the drop shadow; these margins were
        # measured on this desktop's theme.
        left = int(geometry["X"]) + 62
        right = int(geometry["X"]) + int(geometry["WIDTH"]) - 60
        bottom = int(geometry["Y"]) + int(geometry["HEIGHT"]) - 67
        button_y = bottom - 23
        buttons = [(left + (right - left) // 4, button_y), (left + 3 * (right - left) // 4, button_y)]

        client = Client(args.quality, args.compression, client_cursor=not args.server_cursor)
        time.sleep(1.5)

        client.wait_quiet()
        idle_start, idle_cpu = time.monotonic(), cpu_ns()
        time.sleep(6)
        idle_percent = (cpu_ns() - idle_cpu) / (time.monotonic() - idle_start) / 1e7

        def measure(stimulus):
            client.wait_quiet()
            mark = time.monotonic()
            stimulus()
            arrival = client.first_arrival_after(mark, timeout=1.0)
            time.sleep(random.uniform(0.08, 0.2))
            return None if arrival is None else arrival - mark

        # After a pause: x11vnc polls more slowly when nothing has happened.
        rested = measure(lambda: client.key(TAB))

        active_start, active_cpu, bytes_before = time.monotonic(), cpu_ns(), client.bytes_in
        keys = [measure(lambda: client.key(TAB)) for _ in range(args.samples)]
        client.pointer(*buttons[0])
        time.sleep(0.4)
        moves = []
        for index in range(args.samples):
            target = buttons[(index + 1) % 2]
            if args.server_cursor:
                # Stay on empty desktop so only the painted pointer changes.
                target = (client.width // 2 + (index % 2) * 40, client.height * 3 // 4)
            moves.append(measure(lambda: client.pointer(*target)))
        active_seconds = time.monotonic() - active_start
        active_percent = (cpu_ns() - active_cpu) / active_seconds / 1e7
        kib = (client.bytes_in - bytes_before) / 1024

        print(f"[{args.label}] x11vnc {' '.join(args.x11vnc_args) or '(defaults)'}; client quality {args.quality}, compression {args.compression}")
        print(f"    key press -> update      : {summarize(keys)}")
        what = "x11vnc alone (painted pointer)" if args.server_cursor else "pointer move -> update   "
        print(f"    {what}: {summarize(moves)}")
        print(f"    first key after 6 s idle : {'no update seen' if rested is None else f'{rested * 1000:.0f} ms'}")
        # A drag, as when drawing: the left button held while the pointer
        # moves 60 times a second for three seconds over empty desktop, which
        # makes the file manager draw a selection rectangle that follows it.
        client.wait_quiet()
        centre_x, centre_y = client.width // 2, client.height * 5 // 8
        client.pointer(centre_x, centre_y)
        time.sleep(0.2)
        drag_start, drag_cpu = time.monotonic(), cpu_ns()
        client.pointer(centre_x, centre_y, buttons=1)
        steps = 180
        for step in range(steps):
            angle = step / steps * 6.283 * 3
            radius = 60 + step
            client.pointer(int(centre_x + radius * math.cos(angle)), int(centre_y + radius * 0.6 * math.sin(angle)), buttons=1)
            time.sleep(1 / 60)
        drag_end = time.monotonic()
        client.pointer(centre_x, centre_y, buttons=0)
        time.sleep(0.5)
        drag_percent = (cpu_ns() - drag_cpu) / (time.monotonic() - drag_start) / 1e7
        times = client.arrivals_between(drag_start, drag_end)
        # Chunks closer than 4 ms belong to the same screen update.
        updates = [t for i, t in enumerate(times) if i == 0 or t - times[i - 1] > 0.004]
        gaps = sorted((b - a) * 1000 for a, b in zip(updates, updates[1:]))
        if gaps:
            drag = (f"{len(updates) / (drag_end - drag_start):4.1f} updates/s, median gap {statistics.median(gaps):.0f} ms, "
                    f"90% under {gaps[int(len(gaps) * 0.9)]:.0f} ms, longest {gaps[-1]:.0f} ms, x11vnc CPU {drag_percent:.0f}%")
        else:
            drag = "no updates seen"
        print(f"    drag, 60 moves/s for 3 s : {drag}")
        print(f"    x11vnc CPU               : {idle_percent:.1f}% of one core idle with a viewer, {active_percent:.1f}% during the test")
        print(f"    data sent during the test: {kib:.0f} KiB in {active_seconds:.0f} s")
    finally:
        if client:
            client.close()
        if dialog:
            dialog.kill()
        subprocess.run(["systemctl", "--user", "stop", UNIT], stderr=subprocess.DEVNULL, env=env)
        try:
            os.rmdir(RUNTIME)
        except OSError:
            pass


if __name__ == "__main__":
    main()
