#!/usr/bin/env bash
#
# Tailscale watchdog for the CV capture-station Pis.
#
# Tablets reach a station only through Tailscale (wss://<pi>.ts.net/ws). On 2026-12-15
# both stations were off the tailnet (CV 1 for 16 days, CV 2 for 17 hours) and Post Mortem
# Inspect showed "WebSocket error". Nobody noticed until a tablet needed a station.
#
# Run as root by cv-tailscale-watchdog.timer every 2 minutes. Each run takes at most ONE
# action, mildest first, and only once the tailnet has been down long enough:
#
#   1. No network at all (no default route) for 2 min  -> ask NetworkManager to rejoin the
#      saved Wi-Fi networks, highest priority first.
#   2. Network but no internet for 5 min               -> try the other saved Wi-Fi networks
#      in range (Fannin_WIFI lost its internet on 2026-10-20 while the Pis stayed joined).
#   3. Internet but Tailscale down for 4 min           -> restart tailscaled.
#   4. Still down after 30 min                         -> reboot (a hung Wi-Fi chip needs it).
#      At most once every 2 hours and 3 times per outage, never while someone is watching
#      the camera, and never when Tailscale only needs a login (a reboot cannot fix that).
#
# Logged out (login expired, as on both stations 2026-12-15): logs in with the auth key in
# /etc/bims/tailscale-authkey if there is one (root-only file), at most every 30 min.
# Otherwise it says so in the journal. Also warns 14 days before the login expires.
#
# Reports the Tailscale state to BIMS (POST /api/cv/stations/<id>/tailscale) so the station
# pages show a yellow warning. Never touches the capture agent, the camera, or any setting. Logs go to the journal:
#   journalctl -u cv-tailscale-watchdog
# Test without changing anything:  sudo DRY_RUN=1 BOOT_GRACE_S=0 ./cv-tailscale-watchdog.sh

set -u

STATE_DIR="${STATE_DIR:-/var/lib/cv-tailscale-watchdog}"
BOOT_GRACE_S="${BOOT_GRACE_S:-300}"
WIFI_REJOIN_AFTER_S="${WIFI_REJOIN_AFTER_S:-120}"
WIFI_SWITCH_AFTER_S="${WIFI_SWITCH_AFTER_S:-300}"
WIFI_SWITCH_INTERVAL_S="${WIFI_SWITCH_INTERVAL_S:-900}"
TS_RESTART_AFTER_S="${TS_RESTART_AFTER_S:-240}"
TS_RESTART_INTERVAL_S="${TS_RESTART_INTERVAL_S:-600}"
REBOOT_AFTER_S="${REBOOT_AFTER_S:-1800}"
REBOOT_INTERVAL_S="${REBOOT_INTERVAL_S:-7200}"
MAX_REBOOTS_PER_OUTAGE="${MAX_REBOOTS_PER_OUTAGE:-3}"
INTERNET_URL="${INTERNET_URL:-https://controlplane.tailscale.com/}"
AGENT_UNIT="${AGENT_UNIT:-bims-capture-agent}"
AUTH_KEY_FILE="${AUTH_KEY_FILE:-/etc/bims/tailscale-authkey}"
LOGIN_INTERVAL_S="${LOGIN_INTERVAL_S:-1800}"
EXPIRY_WARN_DAYS="${EXPIRY_WARN_DAYS:-14}"
STATION_ENV="${STATION_ENV:-/etc/bims/station.env}"
REPORT_INTERVAL_S="${REPORT_INTERVAL_S:-600}"
DRY_RUN="${DRY_RUN:-0}"

log() { echo "cv-tailscale-watchdog: $*"; }
run() {
	if [ "$DRY_RUN" = "1" ]; then log "DRY_RUN: $*"; return 0; fi
	"$@"
}
get() { cat "$STATE_DIR/$1" 2>/dev/null || echo "${2:-0}"; }
put() { echo "$2" >"$STATE_DIR/$1"; }

mkdir -p "$STATE_DIR"
now=$(date +%s)

uptime_s=$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 999999)
if [ "$uptime_s" -lt "$BOOT_GRACE_S" ]; then
	log "booted ${uptime_s}s ago; waiting out the ${BOOT_GRACE_S}s startup grace"
	exit 0
fi

# Prints "<BackendState> <online true|false> <key expiry|none>", e.g. "Running true 2027-06-01T00:00:00Z".
ts_state() {
	tailscale status --json 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    print("NoDaemon false none"); sys.exit()
self = d.get("Self") or {}
print(d.get("BackendState", "Unknown"), "true" if self.get("Online") else "false", self.get("KeyExpiry") or "none")
' 2>/dev/null || echo "NoDaemon false none"
}

has_route() { ip route show default 2>/dev/null | grep -q .; }
has_internet() { curl -sS -m 10 -o /dev/null "$INTERNET_URL" 2>/dev/null; }

# Saved Wi-Fi connections, highest autoconnect priority first.
saved_wifi() {
	nmcli -t -f NAME,TYPE con show 2>/dev/null | awk -F: '$2 == "802-11-wireless" { print $1 }' |
		while IFS= read -r name; do
			prio=$(nmcli -g connection.autoconnect-priority con show "$name" 2>/dev/null || echo 0)
			echo "${prio:-0}:$name"
		done | sort -t: -k1,1nr | cut -d: -f2-
}
ssid_of() { nmcli -g 802-11-wireless.ssid con show "$1" 2>/dev/null; }
active_wifi() { nmcli -t -f NAME,TYPE con show --active 2>/dev/null | awk -F: '$2 == "802-11-wireless" { print $1; exit }'; }

# Tell BIMS the Tailscale state so the station pages can show a yellow warning (logged out,
# off Tailscale, login expiring). Goes over plain internet, so it works while logged out.
# Sent when the state changes and every REPORT_INTERVAL_S; a failed send retries next run.
env_value() { sed -nE "s/^$1=\"?([^\"]*)\"?\r?$/\1/p" "$STATION_ENV" 2>/dev/null | head -1; }
report_to_bims() {
	local station_id bims_url key expiry_json body sig code
	station_id=$(env_value STATION_ID)
	bims_url=$(env_value BIMS_URL)
	key=$(env_value STATION_AGENT_KEY)
	if [ -z "$station_id" ] || [ -z "$bims_url" ] || [ -z "$key" ]; then return 0; fi
	expiry_json=null
	[ -n "$key_expiry" ] && [ "$key_expiry" != "none" ] && expiry_json="\"$key_expiry\""
	body="{\"state\":\"$backend\",\"online\":$online,\"keyExpiry\":$expiry_json}"
	sig="$backend $online $key_expiry"
	if [ "$sig" = "$(get last_report_sig '')" ] && [ $((now - $(get last_report))) -lt "$REPORT_INTERVAL_S" ]; then return 0; fi
	if [ "$DRY_RUN" = "1" ]; then log "DRY_RUN: report to BIMS: $body"; return 0; fi
	code=$(printf 'x-station-agent-key: %s\n' "$key" | curl -sS -m 15 -o /dev/null -w '%{http_code}' \
		-H @- -H 'content-type: application/json' -X POST --data "$body" \
		"${bims_url%/}/api/cv/stations/${station_id}/tailscale" 2>/dev/null)
	if [ "${code:-000}" -ge 200 ] && [ "${code:-000}" -lt 300 ]; then
		put last_report "$now"
		put last_report_sig "$sig"
	elif [ "$sig" != "$(get last_report_fail_sig '')" ]; then
		put last_report_fail_sig "$sig"
		log "could not report to BIMS (HTTP ${code:-none}); will retry"
	fi
}

read -r backend online key_expiry <<<"$(ts_state)"
report_to_bims

if [ "$backend" = "Running" ] && [ "$online" = "true" ]; then
	# Tailscale logs a device out when its key expires (180 days by default). That took both
	# stations off the tailnet in 2026-12. Warn ahead of it, once a day.
	if [ -n "$key_expiry" ] && [ "$key_expiry" != "none" ]; then
		expiry_s=$(date -d "$key_expiry" +%s 2>/dev/null || echo 0)
		left_days=$(( (expiry_s - now) / 86400 ))
		if [ "$expiry_s" -gt 0 ] && [ "$left_days" -le "$EXPIRY_WARN_DAYS" ] && [ $((now - $(get last_expiry_warn))) -ge 86400 ]; then
			put last_expiry_warn "$now"
			log "WARNING: Tailscale login expires in $left_days days ($key_expiry). Disable key expiry for this machine in the Tailscale admin console."
		fi
	fi
	down_since=$(get down_since)
	if [ "$down_since" != "0" ]; then
		log "tailnet back after $(( (now - down_since) / 60 )) min (reboots this outage: $(get reboots))"
	fi
	put down_since 0
	put reboots 0
	exit 0
fi

down_since=$(get down_since)
if [ "$down_since" = "0" ]; then
	down_since=$now
	put down_since "$now"
fi
down_for=$((now - down_since))

route=no; has_route && route=yes
internet=no; [ "$route" = "yes" ] && has_internet && internet=yes
log "tailnet down ${down_for}s: tailscale=$backend online=$online route=$route internet=$internet"

if [ "$backend" = "NeedsLogin" ] || [ "$backend" = "NeedsMachineAuth" ]; then
	since_login=$((now - $(get last_login_try)))
	if [ -s "$AUTH_KEY_FILE" ] && [ "$internet" = "yes" ] && [ "$since_login" -ge "$LOGIN_INTERVAL_S" ]; then
		put last_login_try "$now"
		log "Tailscale is logged out: logging in with the auth key in $AUTH_KEY_FILE"
		run tailscale login --timeout=60s --auth-key="file:$AUTH_KEY_FILE" 2>&1 | tail -2
		read -r backend online key_expiry <<<"$(ts_state)"
		log "after login: tailscale=$backend online=$online"
	else
		log "Tailscale is logged out (login expired or machine removed). Approve the device in the Tailscale admin console, or put an auth key in $AUTH_KEY_FILE. A reboot cannot fix this."
	fi
	exit 0
fi

# 4) reboot: last resort, checked first so a long outage still gets one.
if [ "$down_for" -ge "$REBOOT_AFTER_S" ]; then
	reboots=$(get reboots)
	since_reboot=$((now - $(get last_reboot)))
	viewers=$(journalctl -u "$AGENT_UNIT" --since "-90 s" --no-pager 2>/dev/null | grep -c "snapshot.jpg\|preview.mjpg")
	if [ "$reboots" -ge "$MAX_REBOOTS_PER_OUTAGE" ]; then
		log "already rebooted $reboots times this outage; leaving it for a person"
	elif [ "$since_reboot" -lt "$REBOOT_INTERVAL_S" ]; then
		log "last reboot ${since_reboot}s ago; next one allowed after ${REBOOT_INTERVAL_S}s"
	elif [ "${viewers:-0}" -gt 0 ]; then
		log "someone is watching the camera; not rebooting"
	else
		put reboots $((reboots + 1))
		put last_reboot "$now"
		log "down ${down_for}s; rebooting (reboot $((reboots + 1)) of $MAX_REBOOTS_PER_OUTAGE this outage)"
		run systemctl reboot
		exit 0
	fi
fi

# 1) no network: rejoin saved Wi-Fi.
if [ "$route" = "no" ]; then
	if [ "$down_for" -ge "$WIFI_REJOIN_AFTER_S" ]; then
		while IFS= read -r con; do
			[ -n "$con" ] || continue
			log "no network: bringing up saved Wi-Fi '$con'"
			if run nmcli -w 45 con up "$con" >/dev/null 2>&1; then
				log "joined '$con'"
				break
			fi
		done <<<"$(saved_wifi)"
	fi
	exit 0
fi

# 2) network without internet: try the other saved Wi-Fi networks in range.
if [ "$internet" = "no" ]; then
	since_switch=$((now - $(get last_wifi_switch)))
	if [ "$down_for" -ge "$WIFI_SWITCH_AFTER_S" ] && [ "$since_switch" -ge "$WIFI_SWITCH_INTERVAL_S" ]; then
		put last_wifi_switch "$now"
		current=$(active_wifi)
		in_range=$(nmcli -t -f SSID dev wifi list --rescan yes 2>/dev/null)
		while IFS= read -r con; do
			[ -n "$con" ] && [ "$con" != "$current" ] || continue
			ssid=$(ssid_of "$con")
			printf '%s\n' "$in_range" | grep -qxF "$ssid" || continue
			log "no internet on '${current:-none}': trying saved Wi-Fi '$con'"
			if run nmcli -w 45 con up "$con" >/dev/null 2>&1 && sleep 5 && has_internet; then
				log "internet works on '$con'; staying"
				exit 0
			fi
		done <<<"$(saved_wifi)"
		if [ -n "$current" ] && [ "$(active_wifi)" != "$current" ]; then
			log "no other network had internet; going back to '$current'"
			run nmcli -w 45 con up "$current" >/dev/null 2>&1
		fi
	fi
	exit 0
fi

# 3) internet works but Tailscale does not: restart tailscaled.
since_restart=$((now - $(get last_ts_restart)))
if [ "$down_for" -ge "$TS_RESTART_AFTER_S" ] && [ "$since_restart" -ge "$TS_RESTART_INTERVAL_S" ]; then
	put last_ts_restart "$now"
	log "internet works but Tailscale is $backend/online=$online: restarting tailscaled"
	run systemctl restart tailscaled
	sleep 20
	read -r backend online key_expiry <<<"$(ts_state)"
	log "after restart: tailscale=$backend online=$online"
fi
exit 0
