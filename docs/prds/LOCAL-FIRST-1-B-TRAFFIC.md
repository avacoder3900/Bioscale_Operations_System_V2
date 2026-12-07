# LOCAL-FIRST-1 B — The Floor's Traffic To BIMS

Measured 2026-12-04, about 23:45 UTC. Part of [LOCAL-FIRST-1](LOCAL-FIRST-1-SCOPE.md).

Everything here was read-only. No robot moved, no run started, nothing was installed or changed.

Sources: the code on master (this worktree), the production database (read-only counts), and read-only shell commands on B07 and the arm Pi.

## Short Answer

The OT-2 Pi can run its own step program. It cannot host a floor database.

The floor sends about 14,000 to 24,000 requests an hour to Vercel while nothing is running.

About 85% of them are one idle loop: the three OT-2 bridges asking for scanner triggers every half second. None arrived in the last 7 days.

A protocol-mode arm loop adds about 6,000 to 13,000 requests an hour, and about 10 of them per cart block the run.

A step-program run blocks on one request per cart: Check Cart.

## Can The OT-2 Pi Do It?

### B07 Hardware, Confirmed

| Item | B07 (`hidden-leaf`) |
| --- | --- |
| Board | Raspberry Pi 3 Model B Rev 1.2 |
| CPU | 4 cores, ARMv7 (Cortex-A53), running 32-bit |
| Kernel And OS | Linux 4.14, `armv7l`, Buildroot 2018.11.1 (Opentrons system v1.19.4) |
| Memory | 903 MB total, no swap |
| Memory Free While Idle | 672 MB available (47 MB truly free, the rest file cache) |
| Root File System | 282 MB, 100% full, read-only |
| `/data` (`/var`) | 13.7 GB, 10.6 GB free |
| CPU While Idle | About 8% busy over 5 s, load 0.17 |
| Temperature | 44 °C |

### What Uses B07's Memory While Idle

| Process | Memory (RSS) |
| --- | --- |
| Opentrons robot server | 98 MB |
| Jupyter notebook | 36 MB |
| Opentrons system server | 36 MB |
| journald | 35 MB |
| Tailscale | 35 MB |
| ot2-bridge | 23 MB |
| Update server | 20 MB |
| ot2-step-runner | 14 MB |

The robot server grows during a run. Its peak was not measured, because no run was allowed.

### Verdict

| Job | On The OT-2 Pi? | Why |
| --- | --- | --- |
| Step runner and its journal | Yes | 14 MB of memory, under 1% CPU, about 1.2 MB of disk for a 24-cart run |
| A floor database (MongoDB) | No | Current MongoDB needs a 64-bit ARMv8.2 CPU; B07 is a 32-bit Pi 3 |
| A floor server for all machines | No | It would share 903 MB with the robot server, and a robot update wipes the root file system |

### The Arm Pi, For Comparison

| Item | Arm Pi (`alejandrospi3`) |
| --- | --- |
| Board | Raspberry Pi 5 Model B Rev 1.1 |
| CPU | 64-bit (`aarch64`), Cortex-A76 |
| Memory | 2 GB, 1.2 GB available, 2 GB swap |
| Already Runs | Arm server, cameras and H.264 video, cable link to B07, Cloudflare tunnel |

The Pi 5's CPU meets MongoDB's 64-bit ARM requirement.

It already runs hot at 1080p video and has no fan, so it is a weak host for a floor database too.

A separate small computer is still the right home for Workstream C.

## Every Floor Machine That Calls BIMS

Rates are per machine unless marked. "Blocks A Run" means a run waits for the answer.

### OT-2 Bridges (B07, B14, R04)

Code: `scripts/ot2-bridge.py`. Versions live: B07 1.7.0, B14 1.6.0, R04 1.4.0.

| Endpoint | Interval | Blocks A Run | Requests / Hour Idle | During A Loop |
| --- | --- | --- | --- | --- |
| `POST /api/agent/scanner/triggers` | 0.5 s after each answer | No | 4,000 to 7,200 | Same |
| `POST /api/agent/ot2/poll` (long-poll) | Held 18 s | Yes, for queue commands | About 195 | Up to 380 (one per command) |
| `POST /api/agent/scanner/event` (heartbeat) | 10 s | No | 360 | Same |
| `POST /api/agent/ot2/commands/{id}/result` and `/progress` | Per command | Yes, BIMS waits on it | 0 | Up to 380 |

The trigger poll is the largest load on the floor. `scanner_triggers` got 0 rows in the last 7 days.

The trigger loop exists only for the legacy per-slot rescan and teach test-scan.

### Step Runner (B07 Only)

Code: `services/ot2-step-runner`. Version 0.2.0, idle.

| Endpoint | Interval | Blocks A Run | Requests / Hour Idle | During A Run |
| --- | --- | --- | --- | --- |
| `GET /api/agent/step-runner/assignment` (long-poll) | Held 20 s | No | About 180 | 0 (paused while running) |
| `POST /api/agent/step-runner/heartbeat` | 10 s | No | 360 | 360 |
| `GET /api/agent/step-runner/control` (long-poll) | Held 20 s, at least 2 s apart | No | 0 | About 180 |
| `POST /api/agent/step-runner/events` | Whenever events are pending, one at a time | No | 0 | About 1 to 2 per second while events flow |
| `POST /api/agent/step-runner/check-cart` | Once per cart | Yes | 0 | 1 per cart |

A 1-cart run journals 409 events and a 3-cart run 764. Up to 200 go in one upload.

### Arm Pi

Code: `services/robot-arm` (the Pi's own copy can differ; its BIMS calls were checked on the Pi and match these).

| Endpoint | Interval | Blocks A Run | Requests / Hour Idle | During A Loop |
| --- | --- | --- | --- | --- |
| `POST /api/robot-arm/tunnel` (arm-tunnel) | 300 s | No | 12 | 12 |
| `POST /api/robot-arm/ot2-commands` | About 1 s while an OT-2 run is current | No | 0 | Up to 3,600 |
| `POST /api/robot-arm/webhook` | Per arm session event | No | 0 | A few per play |
| `POST /api/robot-arm/chute-scans` | Per chute scan | No | 0 | 1 per cart (scanner unplugged since 2026-11-16) |
| `POST /api/robot-arm/changes` | Per change made on the Pi | No | Rare | Rare |
| `POST /api/robot-arm/wax-fill/drive` | Per loop step, only with Arm Pi Drives The Loop on | Yes | 0 | Off by default |

### Lab iMac Link Monitor

Code: `scripts/imac-linkmon.py`. Posts `POST /api/agent/robot-link/samples` every 60 s for all three robots.

About 60 requests an hour. It writes 1 sample per robot per minute. It never blocks a run.

### CV Stations (2 Pis)

Code: `services/bims-capture-agent`. Both stations were online at 23:52 UTC.

| Endpoint | Interval | Blocks A Run | Requests / Hour Idle | Busy |
| --- | --- | --- | --- | --- |
| `POST /api/cv/stations/{id}/heartbeat` | 30 s | No | 120 | 120 |
| `POST /api/cv/capture-ingest` | Per photo (sequence shots 2 s apart) | No | 0 | Up to 1,800 during a sequence; 122 in the busiest hour |

The inspect pages keep a WebSocket to the station with a ping every 60 s. It goes to the station, not to Vercel.

### SPU Devices (Particle Webhooks)

Particle's cloud calls BIMS for each device event.

| Event | 7 Days | Busiest Hour | Blocks |
| --- | --- | --- | --- |
| `validate-cartridge` | 423 | About 14 | Yes, the device waits for the answer before a test |
| `upload-test` | 420 | About 12 | No |
| `device-log` | 122 | About 4 | No |

Chunked uploads (`device_chunks`) added 1,030 rows, up to 241 in one hour.

### Scanner Bridges

The standalone `scripts/scanner-bridge.py` is retired. The OT-2 bridges took over its job.

No standalone scanner bridge sent a heartbeat. Only the three OT-2 bridges have heartbeat rows.

Scan boxes on pages (buckets, audit) are keyboard scanners. They cost one request per scan.

## Browser Pages On The Floor

Every request below goes browser → Vercel, and many go on from Vercel to a Pi or an OT-2.

### Robot Arm Run Tab, Protocol Mode

| Request | Interval | Goes On To | Blocks The Loop | Requests / Hour |
| --- | --- | --- | --- | --- |
| Cycle actions (`awaitParked`, `cycleScanStart`, `cycleScanRead`, `cycleDecide`, `cycleFillWait`, `cycleWithdrawDone`, `cycleGrabDone`, skip and fail steps) | About 8 to 10 per cart | Arm Pi over the tunnel, then the cable to B07 | Yes | About 10 per cart |
| Playback poll (`?/playback`) | 0.5 s during each arm play | Arm Pi | Yes, the next step waits for the play to end | Up to 7,200 while playing |
| Run status (`EmbeddedRunController`) | 2 s (1 s on the direct tailnet path) | OT-2 through the Pi or the bridge queue | No | 1,800 to 3,600 |
| `loopState` | 1 s while a loop is ending | Database | Yes, at the end | Up to 3,600 for a short time |
| `/api/opentrons-lab/robots/health` | 10 s | Database (bridge heartbeat row) | No | 360 |
| `/api/robot-arm/thermal` | 10 s (3 s when hot) | Arm Pi | No | 360 to 1,200 |
| `/api/robot-arm/chute-scans` | 10 s | Database | No | 360 |
| Layout reload (`invalidateAll`) | After each action | Arm Pi: preflight, cameras, thermal | No | About 10 per cart |

The 63 recorded loops showed about 20 s of each cart's 59 s of OT-2 work spent waiting in these steps.

### Robot Arm Run Tab, Step Program Mode

| Request | Interval | Goes On To | Blocks The Run |
| --- | --- | --- | --- |
| `/api/robot-arm/step-runs/{id}` | 1 s | Database | No |
| Health, thermal, chute warning | 10 s each | As above | No |

About 4,700 requests an hour, none blocking. The runner, not the browser, drives the run.

### Other Floor Pages

| Page | Interval | Blocks |
| --- | --- | --- |
| Robots board (`RobotBoard`) | Health 10 s | No |
| Wax, reagent and diluent fill wizards (`EmbeddedRunController`) | 2 s | No |
| `/opentrons-clone` | 15 s | No |
| Teach pose editor | 0.3 s while open | No (no run) |
| Maintenance Control | 2 s | No |
| Jog | 2 s | No |
| Solenoid panel | 3 s | No |
| Depth panel | 5 s | No |
| Validation and magnetometer pages | 0.4 s to 18 s | No |

### Arm Camera Video

The live view goes browser → Cloudflare tunnel or tailnet → arm Pi, not through Vercel.

A browser on the floor still sends the floor camera's video out to the internet and back.

## BIMS Calling The Floor

| Path | Used For | Transport |
| --- | --- | --- |
| Bridge queue (`ot2_bridge_commands`) | Every OT-2 call for B14 and R04, and B07's fallback | The bridge's long-poll picks it up |
| Arm Pi proxy (`ot2-arm-link.ts`) | B07's OT-2 calls in protocol mode | Vercel → Cloudflare tunnel → arm Pi → USB cable → B07 |
| Arm Pi direct | Plays, playback, thermal, preflight, cameras, GPIO | Vercel → Cloudflare tunnel or Funnel → arm Pi |
| Direct tailnet | Browser-side run status | Browser → `ot2-<slot>.ts.net/bridge/` |

Queue load in the last 30 hours: up to 381 commands an hour on one bridge (R04 at 16:00 UTC, 2026-12-04).

Of 2,029 queued commands, 1,996 were plain `http` relays to a robot's API.

## Database Load Behind The Polls

Each long-poll re-reads Atlas while it holds the request.

| Poll | Atlas Operations Per Request | Per Hour Idle |
| --- | --- | --- |
| Bridge command poll | 1 `updateMany` + up to 72 `findOneAndUpdate` (every 250 ms) | About 14,000 per bridge, 43,000 for three |
| Scanner trigger poll | 1 `findOneAndUpdate` | 12,000 to 21,600 for three |
| Runner assignment | About 40 reads (every 500 ms) plus a stale-run sweep | About 7,400 |
| Runner control (during a run) | About 67 reads (every 300 ms) | About 12,000 while running |
| Heartbeats | 1 upsert, plus 1 sample insert a minute | About 1,500 |

Expected from floor polls while idle: about 65,000 to 75,000 operations an hour, or 18 to 21 a second.

Measured on Atlas over 2 minutes at 23:50 UTC, nothing running: 40 commands, 3.1 queries and 0.5 updates a second.

The cluster also serves the research app and the drivers' own connection checks. So the floor's idle polls are roughly half of Atlas's idle load.

The long-polls also keep about 4 Vercel functions busy around the clock (3 bridges and the runner).

## Measured Writes, Last 7 Days

| Collection | Rows | Average / Hour | Busiest Hour | Source |
| --- | --- | --- | --- | --- |
| `robot_link_samples` | 54,199 | 323 | 335 | Bridges (daemon) and iMac, about 1 a minute each, per robot |
| `ot2_bridge_commands` | 2,029 (kept about 30 h) | 12 | 578 | Queued OT-2 calls |
| `robot_arm_moves` | 1,033 | 6 | 161 | Video 628, arm 182, GPIO 166, OT-2 56 |
| `device_events` | 1,025 | 6 | 88 | SPU webhooks, 8 thermal rows |
| `webhook_logs` | 965 | 6 | 85 | Particle |
| `device_chunks` | 1,030 | 6 | 241 | SPU chunked uploads |
| `cv_images` | 887 | 5 | 122 | CV stations |
| `scanner_triggers` | 0 | 0 | 0 | Nobody asked for a trigger scan |
| `scanner_events` (non-heartbeat) | 0 | 0 | 0 | Heartbeats are one row per device, overwritten |

`robot_link_samples` splits evenly: about 9,100 to 9,400 per robot from each of daemon and iMac.

## Requests Per Hour, Totals

| State | Requests / Hour To Vercel | Of Which Block A Run |
| --- | --- | --- |
| Floor Idle | 14,000 to 24,000 | 0 |
| Idle Without The Trigger Poll | About 2,500 | 0 |
| Protocol-Mode Arm Loop (Run Tab Open) | Idle + 6,000 to 13,000 | About 10 per cart, plus the playback poll during plays |
| Step-Program Run (Run Tab Open) | Idle + about 4,000 to 9,000 | 1 per cart (Check Cart) |
| B14 Or R04 Wizard Fill | Idle + about 2,200 to 4,000 | Each queued OT-2 call |

Ranges come from the round trip: a poll that waits 0.5 s after each answer runs faster when the link is fast.

## What This Means For The Floor Server

### Quick Wins, No New Machine

| Change | Saves | Risk |
| --- | --- | --- |
| Slow the trigger poll to 5 s, or make it a long-poll | About 11,000 to 20,000 requests and Atlas operations an hour | Per-slot rescan answers up to 5 s later; protocol bridges change, so it needs a version bump and approval |
| Long-polls wait on a change stream, not a 250 ms re-read | About 50,000 Atlas operations an hour | Server change; Protocol mode keeps the same wire |
| Pre-fetched Check Cart (Workstream A) | The last blocking trip in step mode | Freshness: a cart changed mid-run is seen late |

These are listed for a decision. None were made.

### What A Floor Server Would Carry

Everything that polls or blocks today goes LAN-only: bridge commands, triggers, runner assignment and control, Check Cart, the Run tab's cycle actions and playback poll.

What it uploads to Atlas is small: about 1,000 to 2,000 rows a day from the tables above, plus step-run events.

Hosting needs a 64-bit machine with its own memory. Not an OT-2. The arm Pi only as a stopgap.

## Not Measured

The robot server's peak memory during a run, because no run was allowed.

B14's and R04's trigger interval, which could be overridden in their `.env` files; B07's uses the default 0.5 s.

Exact Vercel request counts, because nobody can open the Vercel logs. The numbers above come from the code and the database.
