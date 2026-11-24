# Remote sign-in on ChoppyMini

Run `sudo ./install.sh` on ChoppyMini from this directory. Installation prepares the next boot and preserves the current desktop connection. After boot, reconnect through the existing ChoppyRemote address, enter the VNC password and sign in at LightDM. The greeter connection ends when Cinnamon starts. Reconnect to the desktop with the same viewer.

The gateway uses a fixed, root-managed socket link. LightDM switches it to a private greeter socket for display :0 and back to the desktop when starting the session. Stopping the greeter socket stops its VNC processes. The greeter accepts the existing VNC password, runs as the lightdm account, and receives connections through a Unix socket accessible to the gateway account. The hook reads the VNC password as its owner and removes the runtime copy during handoff. The gateway's identity checks and lockout apply to both backends.

Run `sudo ./install.sh rollback` from this directory to restore desktop-only operation. SSH stays available for recovery. Run `python3 test-lightdm.py` for the disposable-display protocol and configuration tests. The live boot test requires an actual restart, remote login, and a second connection to Cinnamon.
