"""Switch only the gateway's fixed socket path. Run as its owner."""
import json
import os
from pathlib import Path
import sys
import tempfile

DESKTOP = "/run/user/1000/choppyremote/vnc.sock"
SEAT = "/run/choppyremote-seat/vnc.sock"


def configure(path, enable):
    config = json.loads(path.read_text())
    if config.get("vncSocket") not in (DESKTOP, SEAT):
        raise ValueError("unexpected gateway socket; configuration was preserved")
    target = SEAT if enable else DESKTOP
    if config["vncSocket"] == target:
        return
    config["vncSocket"] = target
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        try:
            json.dump(config, out, indent=2)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
            os.replace(out.name, path)
        finally:
            Path(out.name).unlink(missing_ok=True)


if __name__ == "__main__":
    mode = sys.argv[1:]
    if mode not in (["enable"], ["disable"]):
        sys.exit("expected enable or disable")
    configure(Path.home() / ".config/choppyremote/config.json", mode == ["enable"])
