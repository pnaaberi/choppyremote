#!/usr/bin/env python3
"""Checks how an x11vnc option set maps key symbols on this machine's real keyboard layout.

Run on ChoppyMini. It starts a throwaway x11vnc on a private unix socket (no
TCP, no password, same-user only, a few seconds), opens a small text box on
the desktop, sends key events the way a browser on a Finnish keyboard does,
and compares what the text box received.

    scripts/x11vnc-keytest.py -- -xkb
    scripts/x11vnc-keytest.py -- -noxkb
"""
import os
import socket
import struct
import subprocess
import sys
import time

RUNTIME = f"/run/user/{os.getuid()}/cmr-keytest"
SOCKET = f"{RUNTIME}/vnc.sock"
UNIT = "cmr-keytest"
SHIFT, ALTGR, RETURN = 0xFFE1, 0xFE03, 0xFF0D
KEY_PAUSE = float(os.environ.get("CMR_KEYTEST_PAUSE", "0.03"))

# (held modifier, characters) as produced by a Finnish keyboard.
CASES = [
    (None, "aäöå-+,.<'1 "),
    (SHIFT, "AÄÖÅ_?;:>*!\"#¤%&/()=^`"),
    (ALTGR, "@£$€{[]}\\~|"),
]


def keysym(char, unicode_symbols=False):
    code = ord(char)
    if unicode_symbols and not (char.isalnum() or char == " "):
        # Ask for the character by its Unicode key symbol. No key of the
        # layout carries that symbol, so x11vnc maps it onto a spare key
        # instead of guessing a key and modifiers.
        return 0x01000000 + code
    return code if code <= 0xFF else 0x01000000 + code


def key(sock, sym, down, pause=True):
    sock.sendall(struct.pack(">BBHI", 4, 1 if down else 0, 0, sym))
    if pause:
        time.sleep(KEY_PAUSE)


def connect():
    sock = socket.socket(socket.AF_UNIX)
    sock.settimeout(5)
    sock.connect(SOCKET)
    sock.recv(12)
    sock.sendall(b"RFB 003.008\n")
    count = sock.recv(1)[0]
    types = sock.recv(count)
    assert 1 in types, f"expected security type None, got {list(types)}"
    sock.sendall(b"\x01")
    assert sock.recv(4) == b"\x00\x00\x00\x00"
    sock.sendall(b"\x01")  # shared
    time.sleep(0.5)
    sock.recv(65536)
    return sock


def run(mode, x11vnc_args):
    env = dict(os.environ, DISPLAY=":0", XAUTHORITY=os.path.expanduser("~/.Xauthority"), LANG="C.UTF-8")
    os.makedirs(RUNTIME, mode=0o700, exist_ok=True)
    subprocess.run(["systemctl", "--user", "stop", UNIT], stderr=subprocess.DEVNULL)
    subprocess.run(["systemctl", "--user", "reset-failed", UNIT], stderr=subprocess.DEVNULL)
    subprocess.run(
        ["systemd-run", "--user", "--quiet", "--collect", f"--unit={UNIT}", "-p", "RestrictAddressFamilies=AF_UNIX",
         "-p", "NoNewPrivileges=true", "-p", "TimeoutStopSec=3", "x11vnc", "-display", ":0", "-auth", env["XAUTHORITY"], "-nopw",
         "-rfbport", "0", "-rfbportv6", "0", "-no6", "-noipv6", "-unixsock", SOCKET, "-forever", "-shared",
         "-norc", "-nolookup", "-quiet", *x11vnc_args],
        check=True, env=dict(os.environ, XDG_RUNTIME_DIR=f"/run/user/{os.getuid()}"),
    )
    try:
        time.sleep(2.5)
        entry = subprocess.Popen(
            ["zenity", "--entry", "--title=ChoppyRemote key test", "--width=560",
             "--text=Automated keyboard check. It closes by itself."],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, text=True,
        )
        time.sleep(1.5)
        sock = connect()
        expected = ""
        for modifier, chars in CASES:
            for char in chars:
                if mode == "hinted" and modifier is not None and not char.isalpha():
                    # Modifier, key and modifier release in one burst; the
                    # key release follows like a normal key-up.
                    key(sock, modifier, True, pause=False)
                    key(sock, keysym(char), True, pause=False)
                    key(sock, modifier, False)
                    key(sock, keysym(char), False)
                elif mode != "modifiers" or modifier is None:
                    sym = keysym(char, unicode_symbols=(mode == "unicode"))
                    key(sock, sym, True)
                    key(sock, sym, False)
                else:
                    key(sock, modifier, True)
                    key(sock, keysym(char), True)
                    key(sock, keysym(char), False)
                    key(sock, modifier, False)
                expected += char
        key(sock, RETURN, True)
        key(sock, RETURN, False)
        try:
            received = entry.communicate(timeout=8)[0].rstrip("\n")
        except subprocess.TimeoutExpired:
            entry.kill()
            received = "<the text box did not close>"
        sock.close()
    finally:
        subprocess.run(["systemctl", "--user", "stop", UNIT], stderr=subprocess.DEVNULL)
        try:
            os.rmdir(RUNTIME)
        except OSError:
            pass
    wrong = [f"{a}→{b}" for a, b in zip(expected, received) if a != b]
    verdict = "PASS" if received == expected else f"FAIL ({len(wrong)} wrong: {' '.join(wrong)})"
    print(f"[{mode:9}] {' '.join(x11vnc_args) or '(defaults)'}: {verdict}")
    if received != expected:
        print(f"    expected {expected!r}\n    received {received!r}")
    return received == expected


if __name__ == "__main__":
    args = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    # "modifiers": as real typing sends it: the modifier is held around the key.
    # "bare":      the character's plain key symbol with no modifier held.
    # "unicode":   symbols by Unicode key symbol (unreliable; kept as a record).
    # "hinted":    as the page sends a symbol that arrives without its modifier:
    #              it adds the modifier a Finnish keyboard would hold.
    modes = os.environ.get("CMR_KEYTEST_MODES", "modifiers,hinted").split(",")
    ok = all([run(mode, args) for mode in modes])
    sys.exit(0 if ok else 1)
