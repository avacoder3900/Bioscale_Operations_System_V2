# OT-2 Wi-Fi Rejoin

Puts an OT-2 back on its saved Wi-Fi when `wlan0` has had no address for two checks (2 minutes).
NetworkManager gives up on a network after the router refuses it a few times; this asks it to try again.

Install (as root on the OT-2; nothing outside `/data`):

```sh
mkdir -p /data/ot2-wifi-rejoin
cp wifi-rejoin.sh /data/ot2-wifi-rejoin/
cp 50-ot2-wifi-rejoin /data/boot.d/ && chmod +x /data/boot.d/50-ot2-wifi-rejoin
/data/boot.d/50-ot2-wifi-rejoin    # start now; at boot Opentrons runs it
```

Logs: `journalctl -u ot2-wifi-rejoin`. Stop: `systemctl stop ot2-wifi-rejoin`. Remove: delete both files.
