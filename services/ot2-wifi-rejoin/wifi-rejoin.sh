#!/bin/sh
# ot2-wifi-rejoin: put the OT-2 back on its saved Wi-Fi when wlan0 stays without an address.
#
# Why (2026-12-10): B07 dropped off Wi-Fi at 02:47 UTC; at 03:32 the router refused it a few
# times, NetworkManager marked the connection 'no-secrets' and never tried again. The step
# runner (which polls BIMS over the internet) was cut off for 13 hours.
#
# Every CHECK_S seconds: if wlan0 has no IPv4 address on MISSES checks in a row, bring up the
# most recently used saved Wi-Fi connection with nmcli. Touches no OT-2 software and no file:
# it only asks NetworkManager to retry what it already has saved.
CHECK_S=60
MISSES=2
misses=0
while true; do
	if ! ip link show wlan0 >/dev/null 2>&1; then
		misses=0
	elif ip -4 addr show wlan0 | grep -q 'inet '; then
		if [ "$misses" -ge "$MISSES" ]; then echo "wlan0 back: $(ip -4 addr show wlan0 | awk '/inet /{print $2}')"; fi
		misses=0
	else
		misses=$((misses + 1))
		if [ "$misses" -ge "$MISSES" ]; then
			con=$(nmcli -t -f TIMESTAMP,TYPE,NAME con show | awk -F: '$2 == "802-11-wireless" { print }' | sort -t: -k1,1nr | head -1 | cut -d: -f3-)
			if [ -n "$con" ]; then
				echo "wlan0 has had no address for $((misses * CHECK_S)) s: rejoining $con"
				nmcli -w 45 con up "$con" 2>&1 | tail -1
			fi
		fi
	fi
	sleep "$CHECK_S"
done
