#!/bin/sh
# A robot software update replaces the root filesystem and drops our unit from
# /etc/systemd/system. /data survives, so put the unit back from there:
#   ssh root@<robot> sh /data/ot2-step-runner/reinstall-after-update.sh
set -e

DEST=/data/ot2-step-runner
UNIT=ot2-step-runner.service

[ -f "$DEST/$UNIT" ] || { echo "ERROR: $DEST/$UNIT not found; run install.sh first" >&2; exit 1; }

remount_ro() { mount -o remount,ro / 2>/dev/null || true; }
mount -o remount,rw /
trap remount_ro EXIT
cp "$DEST/$UNIT" "/etc/systemd/system/$UNIT"
systemctl daemon-reload
systemctl enable "$UNIT"
remount_ro
trap - EXIT

systemctl restart "$UNIT"
echo "ot2-step-runner unit restored and restarted."
