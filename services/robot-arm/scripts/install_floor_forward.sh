#!/bin/sh
# Floor helper port forward on the arm Pi (Floor Helper Contract v1).
#
# The Step Program runner on B07 reaches the lab iMac's floor helper through this Pi:
#   B07 --USB cable--> eth1 169.254.42.1:8790  ==DNAT==>  10.77.0.81:8790 (the iMac) out eth0, masqueraded
#
# Usage (needs sudo; do not run without Alejandro's go):
#   sudo sh install_floor_forward.sh install   copy itself to /usr/local/sbin, add the NetworkManager
#                                              dispatcher hook (applies when eth1 or eth0 comes up), apply now
#   sudo sh install_floor_forward.sh apply     (re)write the rules now; idempotent
#   sudo sh install_floor_forward.sh remove    delete the rules, the hook, the sysctl file; restore ip_forward
#   sudo sh install_floor_forward.sh status    show the table
#
# The rules live in their own nftables table (ip bims_floor_forward). The one exception is a single tagged
# accept at the top of NetworkManager's nm-shared-<OUT_IF> forward chain (see nm_shared_allow).
# Overrides: FLOOR_IN_IF (eth1), FLOOR_OUT_IF (eth0), FLOOR_MAC_IP (10.77.0.81),
# FLOOR_PORTS ("8790 5190": the floor helper and floor BIMS, 2026-12-10; FLOOR_PORT still works for one port).
set -eu

IN_IF="${FLOOR_IN_IF:-eth1}"
OUT_IF="${FLOOR_OUT_IF:-eth0}"
MAC_IP="${FLOOR_MAC_IP:-10.77.0.81}"
PORTS="${FLOOR_PORTS:-${FLOOR_PORT:-8790}}"
# nft set syntax: { 8790, 5190 }. Each port keeps its number on the Mac.
PORTSET="{ $(echo $PORTS | sed 's/ /, /g') }"
TABLE="bims_floor_forward"

SBIN=/usr/local/sbin/bims-floor-forward
HOOK=/etc/NetworkManager/dispatcher.d/90-bims-floor-forward
SYSCTL=/etc/sysctl.d/90-bims-floor-forward.conf
PREV=/etc/bims-floor-forward.prev-ip-forward
NFT=$(command -v nft || echo /usr/sbin/nft)

need_root() {
	if [ "$(id -u)" -ne 0 ]; then
		echo "run with sudo" >&2
		exit 1
	fi
}

do_apply() {
	need_root
	# Forwarding must be on for DNAT to reach the other interface.
	sysctl -q -w net.ipv4.ip_forward=1
	# One transaction: create-if-missing, delete, recreate. Never touches another table.
	"$NFT" -f - <<EOF
table ip $TABLE {}
delete table ip $TABLE
table ip $TABLE {
	chain prerouting {
		type nat hook prerouting priority dstnat; policy accept;
		iifname "$IN_IF" tcp dport $PORTSET dnat to $MAC_IP
	}
	chain postrouting {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "$OUT_IF" ip daddr $MAC_IP tcp dport $PORTSET ct status dnat masquerade
	}
	chain forward {
		type filter hook forward priority filter; policy accept;
		iifname "$IN_IF" oifname "$OUT_IF" ip daddr $MAC_IP tcp dport $PORTSET ct status dnat accept
		iifname "$OUT_IF" oifname "$IN_IF" ct state established,related accept
		# Only the floor flows (helper, floor BIMS) cross from the robot cable to the LAN.
		iifname "$IN_IF" oifname "$OUT_IF" drop
	}
}
EOF
	nm_shared_allow
	echo "floor forward: $IN_IF:$PORTSET -> $MAC_IP (same ports) via $OUT_IF"
}

# NetworkManager "shared" mode on $OUT_IF owns table ip nm-shared-$OUT_IF, whose forward chain ends in
# `oifname "$OUT_IF" reject`. An accept in our table does not stop another table's reject, so the one
# floor helper flow is accepted at the top of NetworkManager's chain too (tagged, re-added on every apply).
NM_TABLE="nm-shared-$OUT_IF"
NM_TAG="bims-floor-forward"
nm_shared_drop_ours() {
	"$NFT" -a list chain ip "$NM_TABLE" filter_forward 2>/dev/null \
		| sed -n "s/.*comment \"$NM_TAG\".*# handle \([0-9]*\).*/\1/p" \
		| while read -r h; do "$NFT" delete rule ip "$NM_TABLE" filter_forward handle "$h"; done
}
nm_shared_allow() {
	"$NFT" list chain ip "$NM_TABLE" filter_forward >/dev/null 2>&1 || return 0
	nm_shared_drop_ours
	"$NFT" insert rule ip "$NM_TABLE" filter_forward iifname "$IN_IF" oifname "$OUT_IF" ip daddr "$MAC_IP" \
		tcp dport "$PORTSET" ct status dnat accept comment "\"$NM_TAG\""
	echo "floor forward: allowed through $NM_TABLE"
}

do_install() {
	need_root
	command -v "$NFT" >/dev/null 2>&1 || { echo "nft not found (apt install nftables)" >&2; exit 1; }
	if [ ! -f "$PREV" ]; then
		cat /proc/sys/net/ipv4/ip_forward > "$PREV"
	fi
	if [ "$(readlink -f "$0")" != "$SBIN" ]; then
		install -m 0755 -o root -g root "$0" "$SBIN"
	fi
	printf 'net.ipv4.ip_forward = 1\n' > "$SYSCTL"
	mkdir -p "$(dirname "$HOOK")"
	cat > "$HOOK" <<EOF
#!/bin/sh
# NetworkManager dispatcher: re-apply the floor helper forward when $IN_IF or $OUT_IF comes up.
case "\$2" in
	up) case "\$1" in
		$IN_IF|$OUT_IF) FLOOR_IN_IF=$IN_IF FLOOR_OUT_IF=$OUT_IF FLOOR_MAC_IP=$MAC_IP FLOOR_PORTS='$PORTS' $SBIN apply 2>&1 | logger -t bims-floor-forward ;;
	esac ;;
esac
exit 0
EOF
	chown root:root "$HOOK"
	chmod 0755 "$HOOK"
	do_apply
}

do_remove() {
	need_root
	"$NFT" -f - <<EOF
table ip $TABLE {}
delete table ip $TABLE
EOF
	nm_shared_drop_ours
	rm -f "$HOOK" "$SYSCTL"
	if [ -f "$PREV" ]; then
		sysctl -q -w net.ipv4.ip_forward="$(cat "$PREV")"
		rm -f "$PREV"
	fi
	rm -f "$SBIN"
	echo "floor forward removed"
}

do_status() {
	"$NFT" list table ip "$TABLE" 2>/dev/null || echo "floor forward: not applied"
	echo "ip_forward = $(cat /proc/sys/net/ipv4/ip_forward)"
}

case "${1:-}" in
	install) do_install ;;
	apply) do_apply ;;
	remove) do_remove ;;
	status) do_status ;;
	*)
		echo "usage: sudo sh $0 install|apply|remove|status" >&2
		exit 2
		;;
esac
