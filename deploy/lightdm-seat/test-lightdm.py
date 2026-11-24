"""Exercise the actual greeter VNC flags on a disposable X display."""
import json
from pathlib import Path
import runpy
import secrets
import socket
import subprocess
import tempfile
from contextlib import ExitStack

package = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory() as work, ExitStack() as processes:
    work = Path(work)
    configure = runpy.run_path(str(package / "configure-gateway.py"))
    config = work / "config.json"
    original = {"vncSocket": configure["DESKTOP"], "allowedNodes": ["fixture"]}
    config.write_text(json.dumps(original))
    configure["configure"](config, True)
    assert json.loads(config.read_text()) == {**original, "vncSocket": configure["SEAT"]}
    configure["configure"](config, False)
    assert json.loads(config.read_text()) == original
    config.write_text('{"vncSocket":"/custom"}')
    try:
        configure["configure"](config, True)
    except ValueError:
        assert config.read_text() == '{"vncSocket":"/custom"}'
    else:
        raise AssertionError("custom socket overwritten")

    def terminate(process):
        process.terminate()
        process.wait(timeout=5)

    # -displayfd selects a free display and reports readiness on stdout.
    xvfb = subprocess.Popen(["Xvfb", "-displayfd", "1", "-nolisten", "tcp",
                             "-screen", "0", "320x240x24"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    processes.callback(terminate, xvfb)
    display = ":" + str(int(xvfb.stdout.readline()))
    password = work / "synthetic.passwd"
    password.write_bytes(secrets.token_bytes(8))
    unit = (package / "choppyremote-greeter@.service").read_text()
    command = next(line.split("=", 1)[1].split() for line in unit.splitlines()
                   if line.startswith("ExecStart="))
    command[command.index(":0")] = display
    command[command.index("%d/xauthority")] = str(work / "empty.xauth")
    (work / "empty.xauth").touch()
    command[command.index("/run/choppyremote-seat/auth/password")] = str(password)
    assert "RestrictAddressFamilies=AF_UNIX" in unit and "User=lightdm" in unit
    client, server = socket.socketpair()
    with client, server:
        client.settimeout(5)
        vnc = subprocess.Popen(command, stdin=server, stdout=server, stderr=subprocess.DEVNULL)
        processes.callback(terminate, vnc)
        server.close()
        with client.makefile("rwb", buffering=0) as rfb:
            assert rfb.read(12) == b"RFB 003.008\n"
            rfb.write(b"RFB 003.008\n")
            assert rfb.read(2) == bytes((1, 2)), "expected VNC password as sole security type"
            rfb.write(bytes((2,)))
            assert len(rfb.read(16)) == 16
            rfb.write(bytes(16))
            assert int.from_bytes(rfb.read(4), "big") != 0, "invalid response accepted"
print("PASS: socket selection, rollback, refusal of custom config, real VNC handshake and failed authentication")
