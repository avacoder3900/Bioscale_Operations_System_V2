#!/usr/bin/env bash
# Install (or update) the Tailscale watchdog on a CV capture-station Pi.
#   cd ~/tailscale-watchdog && sudo bash install.sh
# Remove:
#   sudo systemctl disable --now cv-tailscale-watchdog.timer
#   sudo rm /etc/systemd/system/cv-tailscale-watchdog.{service,timer} /usr/local/bin/cv-tailscale-watchdog.sh
#   sudo systemctl daemon-reload
set -euo pipefail
cd "$(dirname "$0")"

if [ "$(id -u)" -ne 0 ]; then
	echo "run with sudo: sudo bash install.sh" >&2
	exit 1
fi

# Strip any CRLF picked up on a Windows checkout before installing.
for f in cv-tailscale-watchdog.sh cv-tailscale-watchdog.service cv-tailscale-watchdog.timer; do
	sed -i 's/\r$//' "$f"
done

# Logs must survive the reboot the watchdog may do, so the cause stays visible.
mkdir -p /var/log/journal

install -m 0755 cv-tailscale-watchdog.sh /usr/local/bin/cv-tailscale-watchdog.sh
install -m 0644 cv-tailscale-watchdog.service /etc/systemd/system/cv-tailscale-watchdog.service
install -m 0644 cv-tailscale-watchdog.timer /etc/systemd/system/cv-tailscale-watchdog.timer
systemctl daemon-reload
systemctl enable --now cv-tailscale-watchdog.timer
systemctl enable tailscaled >/dev/null 2>&1 || true

echo
echo "installed. Next run:"
systemctl list-timers cv-tailscale-watchdog.timer --no-pager | head -3
echo
echo "Dry run now:  sudo DRY_RUN=1 BOOT_GRACE_S=0 /usr/local/bin/cv-tailscale-watchdog.sh"
echo "History:      journalctl -u cv-tailscale-watchdog --no-pager | tail -20"
