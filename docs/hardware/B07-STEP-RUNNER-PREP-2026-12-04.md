# B07 Step Runner Prep — 2026-12-04

Checked at about 19:50 UTC on 2026-12-04.
All checks were read-only.
Nothing was broken, so nothing was changed.
No robot or arm motion, no runs, no restarts.

## Result

- B07's ot2-bridge is active and reaching BIMS.
- The arm Pi cable profile is persistent at 169.254.42.1/16.
- Both clocks are NTP-synced. B07 is about 9 ms off the arm Pi.
- B07 and the arm Pi reach each other over the cable.
- Nothing blocks the runner install.

## Arm Pi Checks

Access: `ssh -i ~/.ssh/id_ed25519_armpi brevitest3@100.103.204.105` (Tailscale).

| Check | Result |
|---|---|
| Hostname | `alejandrospi3` |
| Uptime | 1 day 20 h |
| eth1 | UP, carrier, `169.254.42.1/16` |
| NM profile `ot2-cable` | autoconnect yes, ipv4.method manual, 169.254.42.1/16, interface eth1, active |
| Time daemon | systemd-timesyncd active, `System clock synchronized: yes`, stratum 3 server |
| Port 8000 | uvicorn bound on `0.0.0.0:8000`, so the cable address is served |
| `GET /health` | `{"status":"ok","service":"robot-arm","version":"0.1.0"}` |
| `GET /ot2/link` | `active: cable`, cable up, rtt 59 ms, robot `OT2CEP20200217B07` |
| Clock From `/ot2/link` | offset 9.3 ms then 9.1 ms, rtt about 21 ms, via cable |
| Scanner Hello | `ot2-bridge/1.7.0`, fresh (age 39 s) |
| `GET /sessions/active` | `{"active":null}`, so the arm is idle |

`/ot2/link` and `/sessions/active` need the `x-api-key` header (`ROBOT_ARM_API_KEY` in `~/robot-arm/.env`).

## B07 Checks

Access: from the arm Pi, `ssh -i ~/.ssh/id_rsa_ot2 root@169.254.199.218`.

| Check | Result |
|---|---|
| Hostname | `hidden-leaf` (robot name `OT2CEP20200217B07`) |
| Uptime | 12 days 11 h |
| Python | 3.10.8 |
| pyserial | 3.5 |
| `/data` Free Space | 10.6 G free of 13.7 G (18% used) |
| ot2-bridge | active, enabled, running since 2026-11-22 |
| Bridge Version | `ot2-bridge/1.7.0` |
| Bridge Journal | heartbeats and polls return 200 (latest at 19:50 UTC) |
| Robot `/health` | api 8.7.0, system v1.19.4, fw v1.1.0 |
| `GET /runs` | no current run; latest run `succeeded`, `current: false` |
| `GET /maintenance_runs/current_run` | `NoCurrentRunFound` |
| eth0 | `169.254.199.218/16` |
| Routes | default via 192.168.1.1 on wlan0; 169.254.0.0/16 on eth0 |
| Time daemon | systemd-timesyncd active, synced to `time3.google.com` (stratum 1) |
| Arm Pi From B07 | `curl http://169.254.42.1:8000/health` returns ok |
| BIMS From B07 | `https://bioscale-operations-system-mongodb.vercel.app/` returns 302 over Wi-Fi |
| Serial Devices | `/dev/ttyACM0`, `/dev/ttyACM1`, `/dev/scanner -> ttyACM0` |
| Calibrator Port | `/data/calibrator_port_hidden-leaf.json` = `/dev/ttyACM1` |
| Tip Trackers | `tip_tracker_hidden-leaf.json`, `tip_tracker_reagent_hidden-leaf.json` (names only) |

### Bridge `.env` Keys (Names Only)

`BIMS_BASE_URL`, `BIMS_AGENT_API_KEY`, `BRIDGE_DEVICE_ID`, `SCANNER_DEVICE_ID`, `SCANNER_SERIAL_PORT`,
`BRIDGE_TOKEN_SECRET`, `BRIDGE_ROBOT_ID`, `ARM_PI_URLS`.

- `BRIDGE_TOKEN_SECRET`: set.
- `BRIDGE_DEVICE_ID`: `ot2-b07-bridge`.
- `BRIDGE_ROBOT_ID`: `2vIu0fzsbqzkZ7_Zjj3h2`.
- `ARM_PI_URLS`: `http://169.254.42.1:8000`.
- `SCANNER_SERIAL_PORT`: `/dev/scanner`.
- The old iMac proxy lines are commented out. No proxy is in use.

### Bridge Job Server

- Bound on `127.0.0.1:31960` only.
- The server takes the `/bridge` prefix: `http://127.0.0.1:31960/bridge/health`.
- It answered 401 `missing bearer token`, so it is up and the token secret is loaded.
- Scan route for the runner: `POST http://127.0.0.1:31960/bridge/scan` with a bearer token signed by `BRIDGE_TOKEN_SECRET`.

## Journal Warnings

These are past and recovered. They need no fix.

- `Connection refused` on `169.254.42.1:8000`, several times on 2026-12-03 and 2026-12-04. These line up with arm service restarts.
- `Read timed out` to BIMS, a few times a day. Heartbeats recover on the next try.

## Clock Offset

- The arm Pi's own cable measurement: B07 is 9.1 to 9.3 ms off, rtt about 21 ms.
- That is within half the rtt, so it is noise-level.
- An SSH-based measure gave 240 to 340 ms. That number is wrong: it counts Python startup on B07.

## Facts For The Runner Install

| Fact | Value |
|---|---|
| Python | 3.10.8 |
| pyserial | 3.5 |
| Install Path | `/data/ot2-step-runner/` (does not exist yet; `/data` is writable) |
| Copy Method | `ssh ... "cat > path" < file` (no sftp on B07) |
| Bridge Job Server | `http://127.0.0.1:31960/bridge/` (scan at `/bridge/scan`), token secret set |
| B07 eth0 | `169.254.199.218/16` |
| Arm Pi URL | `http://169.254.42.1:8000`, reachable from B07 |
| BIMS | reachable from B07 directly over Wi-Fi |
| Clock Offset | about 9 ms, both NTP-synced |
| Disk Free | 10.6 G on `/data` |
| Calibrator Port | `/dev/ttyACM1` |
| Scanner Port | `/dev/scanner -> /dev/ttyACM0` |
| Robot API | `http://127.0.0.1:31950`, header `opentrons-version: *` |

## Changes Made

None. No backups were needed.

## Blockers

None on the hardware side.
The runner still needs a systemd unit. The root fs is read-only, so check how `ot2-bridge.service` was installed before adding one.
The runner also needs the arm Pi's `ROBOT_ARM_API_KEY` in its own env file.
