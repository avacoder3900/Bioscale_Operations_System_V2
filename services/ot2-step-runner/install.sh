#!/bin/sh
# Install the Step Program runner on an OT-2 (run on the robot, as root):
#   scp -O -r services/ot2-step-runner root@<robot>:/data/ot2-step-runner-src
#   ssh root@<robot> sh /data/ot2-step-runner-src/install.sh
#
# Copies the runner to /data/ot2-step-runner/, writes .env from .env.example
# when it is missing, and installs ot2-step-runner.service (the root
# filesystem is remounted read-write for the copy, then read-only again —
# the same steps as the bridge). It never touches ot2-bridge.
set -e

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST=/data/ot2-step-runner
UNIT=ot2-step-runner.service

mkdir -p "$DEST"
if [ "$SRC" != "$DEST" ]; then
    for f in "$SRC"/*.py "$SRC/$UNIT" "$SRC/.env.example" "$SRC/install.sh" "$SRC/reinstall-after-update.sh" "$SRC/README.md"; do
        [ -f "$f" ] && cp "$f" "$DEST/"
    done
fi
chmod 755 "$DEST/runner.py" "$DEST/install.sh" "$DEST/reinstall-after-update.sh"

if [ ! -f "$DEST/.env" ]; then
    cp "$DEST/.env.example" "$DEST/.env"
    chmod 600 "$DEST/.env"
    echo "Wrote $DEST/.env from .env.example: fill in the REPLACE values, then run this script again."
fi

python3 -c 'import serial' 2>/dev/null || echo "WARNING: pyserial is missing (the OT-2 image normally ships it); the calibrator probe will not work."

remount_ro() { mount -o remount,ro / 2>/dev/null || true; }
mount -o remount,rw /
trap remount_ro EXIT
cp "$DEST/$UNIT" "/etc/systemd/system/$UNIT"
systemctl daemon-reload
systemctl enable "$UNIT"
remount_ro
trap - EXIT

if grep -q 'REPLACE' "$DEST/.env"; then
    echo "Installed but not started: $DEST/.env still has REPLACE values."
    exit 0
fi
systemctl restart "$UNIT"
echo "ot2-step-runner installed and started. Logs: journalctl -u ot2-step-runner -f"
