# Running Several Robot Arm Sets

Written 2026-12-10 against `origin/master` at `5ffdf059`.

A Robot Arm Set is one OT-2 plus one arm Pi.
The arm Pi brings its arm, camera, chute scanner, conveyor, solenoids and calibrations.
Today there is one Set: Set 1, "Robot 3 B07 Set", B07 with `alejandrospi3`.
The code assumed that one Set everywhere; the steps below take that away piece by piece.

## Why The Name Is Robot Arm Set

The name is Robot Arm Set: `RobotArmSet` in code, `setId` on rows, collection `robot_arm_sets`, "Set 1" in the UI.
Line, Bay, Cell and Setup are not used for it.
"Line" was also ruled out because it already means three other things in this repo.

| Existing Use | Where |
| --- | --- |
| Connection path, `tailnet` vs `queue` | `docs/agent/CONNECTION-ARCHITECTURE.md` |
| Rack offset family, `RackLine = 'standard' \| 'arm'` | `rack-offsets.ts:31`, `arm_line_labware_offsets` |
| Stage fluid, `StageLine = 'wax' \| 'reagent'` | `arm-wax-fill.ts:118, 571` |

## Single-Set Assumptions Today

### How BIMS Reaches The Arm Pi

| Where | Assumption | Becomes |
| --- | --- | --- |
| `robot-arm-client.ts:92, 104` | `ROBOT_ARM_BASE_URL`, one Funnel URL | Per-Set route list |
| `robot-arm-client.ts:381, 429, 957` | `ROBOT_ARM_API_KEY`, one key | Per-Set key, or shared key plus a Set header |
| `robot-arm-client.ts:60-61` | Module caches `tunnelCache`, `lastGoodRoute` | Maps keyed by Set |
| `robot-arm-client.ts:72` | `RobotArmEndpoint.findById('tunnel')` | One row per Set |
| `robot-arm-client.ts:266-267` | Module `moveSeq`, `latestBefore` | Per Set |
| `robot-arm-client.ts:976` | The `robotArm` singleton every caller imports | `armClient(set)` factory |
| `api/robot-arm/tunnel/+server.ts:25, 45-48, 70` | The Pi registers its URL with no identity | The Pi sends its Set identity |
| `api/robot-arm/cameras/stream-url/+server.ts:63, 76, 85` | Reads the `'tunnel'` row and the env URLs | Per Set |
| `api/robot-arm/chute-scans/+server.ts:23`, `changes/+server.ts:28, 40`, `ot2-commands` | Inbound Pi calls checked against the one key | Resolve the Set from the caller |
| `api/robot-arm/webhook/+server.ts:4` | Pi run events carry `{run_id, event}` only | Run carries its Set |
| `ot2-arm-link.ts:63, 103` | One 20 s cache; reads the singleton settings | Per Set |
| `robot-arm-gpio-events.ts:43`, `robot-arm-video-events.ts:29` | One `lastRun` sync throttle; rows have no arm field | Per Set, rows stamped |
| `robot-arm-animation.ts:298, 864` | Module flags `moveRouteMissing`, `droopPurged` | Per Set (or removed, see audit B3) |

### Fixed Ids And Singleton Documents

| Where | Singleton |
| --- | --- |
| `db/models/arm-wax-fill-settings.ts:37` | `ArmWaxFillSettings` `_id: 'default'`, read in `arm-wax-fill.ts`, `ot2-arm-link.ts:103`, `robot-arm-archive.ts:106`, `robot-arm-conveyor.ts:81, 151-154`, `robot-arm-tests.ts:288`, `step-program/service.ts:421, 475, 494, 504, 734, 749`, `api/robot-arm/ot2-link/+server.ts:48` |
| `arm-wax-fill-settings.ts:39` | `robotId`, "the OT-2 the arm feeds": today's de facto Set definition |
| `robot-arm-home.ts:21` | `HOME_ID = 'home'`, one Home encoder pose |
| `robot-arm-motion.ts:20` | `LEASE_ID = 'arm'`, one motion lease |
| `robot-arm-conveyor.ts:19`, `api/robot-arm/thermal/+server.ts:38`, `maintenance/control/+page.server.ts:31`, `robot-arm/+layout.server.ts:101` | `DeviceEvent` id `'robot-arm-pi'` |
| `robot-arm-animation.ts:1525, 1545`, `tunnel/+server.ts:70` | Audit `recordId` / `changedBy` `'robot-arm-pi'` |

### Locks And Run Ownership

| Where | Assumption |
| --- | --- |
| `robot-arm-motion.ts:20` | Return Home, Play, Go To Pose and every Step Program run (`step-program/runs.ts:27`, 30 min TTL) share one lease. A run on Set 2 would block Return Home on Set 1. |
| `robot-arm-lock.ts:83-92` | `deriveArmHolder()` takes the newest open `RobotArmRun` of all; `robot_arm_runs` has no arm field. `robot-arm-stop.ts:31` uses it. |
| `robot-arm-stop.ts:38, 44` | Stop and torque go to the one Pi |
| `step-program/arm-link.ts:61` | `getRunnerArmLink` takes any active runner. With two Sets the banner could show the other Set's cable. |
| `api/robot-arm/quiet/+server.ts:32, 48, 49` | Runner check is per robot; the arm Pi check is global; the robot is looked up in `Equipment`, not `OpentronsRobot` |
| `step-program/service.ts:918`, `run/+page.server.ts:632` | Recover targets the settings `robotId` |

### Arm-Specific Data In Global Collections

Encoder steps and camera intrinsics belong to one physical arm.
These collections have no arm field.

| Collection | Today's Key |
| --- | --- |
| `robot_arm_poses`, `robot_arm_move_sets`, `robot_arm_sequences` | `_id`, index `{archivedAt, name}` |
| `robot_arm_home` | `'home'` |
| `robot_arm_camera_presets` | `cameraName` |
| `robot_arm_tag_calibrations`, `robot_arm_pose_calibrations`, `robot_arm_tags` | `cameraName`, `poseId` |
| `robot_arm_recording_cleanups`, `robot_arm_archive_entries`, `robot_arm_deleted_recordings` | Recording name, which is a file on one Pi's disk |
| `robot_arm_moves`, `robot_arm_changes`, `robot_arm_test_runs`, `robot_arm_unit_runs`, `robot_arm_verified_runs`, `robot_arm_datasets`, `robot_arm_runs` | None |
| `robot_arm_chute_scans` | Stores the Pi `host` (`robot-arm-chute-scan.ts:30`), not indexed: the only Pi identity BIMS keeps today |

### Pi And Runner Side

| Where | Assumption |
| --- | --- |
| `services/robot-arm` (all outbound calls) | No identity. Only `socket.gethostname()` on chute scans (`barcode.py:332, 352`) and changes (`bims_changes.py:187`) |
| `arm_tunnel.py:39, 82`, `outbox.py:371`, `ot2_link.py:872` | One BIMS URL each, no identity in the body |
| `ot2_link.py:5-6, 85-99` | Finds its OT-2 over the cable (`eth1`, Pi at 169.254.42.1). Already per Set by wiring |
| `conveyor.py:87`, `gpio.py:81`, `barcode.py:84`, `depth.py:137` | Pins and ports come from the Pi's env. Already per Set |
| `ot2-step-runner/runner.py:79`, `compile/constants.ts:125` | `ARM_PI_URL = http://169.254.42.1:8000`. Every cable is point to point, so this holds for every Set |

### Already Per Device

These need no change and anchor the design.

| Piece | Key |
| --- | --- |
| `step_program_runners` | `_id = deviceId` (`ot2-<slot>-steprunner`), with `robotId`, `armLink`, `floorLink` |
| `step_program_runs`, `step_programs` | `robot._id`, `deviceId`; indexed |
| `arm_wax_fill_calibrations` | `_id` = OT-2 robot id |
| `arm_line_labware_offsets`, `arm_line_labware_pins`, `robot_deck_offsets`, `tip_calibrator_fixtures` | `robotId` |
| `ot2_bridge_commands`, `ot2_direct_calls`, `ot2_move_syncs`, OT-2 rows in `robot_arm_moves` | `robot` |
| Run Mode | `runModeByRobot` map (goes with the Protocol-mode removal) |

Because each arm Pi is cabled to exactly one OT-2, the OT-2 robot id is a natural Set key.

## The Robot Arm Set Data Model

A Robot Arm Set is one arm Pi, one robot arm and one Opentron, plus that Pi's own solenoids and conveyor belt (on its GPIO) and its camera, with room for more controls later (user, 2026-12-10).
Built in Step 1: collection `robot_arm_sets`, model `RobotArmSet` in `src/lib/server/db/models/robot-arm-set.ts`.

```ts
const robotArmSetSchema = new Schema(
  {
    _id: { type: String, default: () => generateId() },
    number: { type: Number, required: true },                  // 1, 2, 3: shown as "Set 1"
    name: { type: String, required: true },                    // 'Robot 3 B07 Set'
    opentron: { robotId: String /* required */, name: String },// OpentronsRobot._id, 'Robot 3 B07'
    arm: { name: String },                                     // 'Robot 3 B07 Robot Arm'
    armPi: {
      name: String,                                            // 'Robot 3 B07 Robot Arm Pi'
      deviceId: String /* required */,                         // 'robot-arm-pi' for Set 1
      hostname: String,                                        // 'alejandrospi3'
      lanUrl: String,                                          // http://10.42.0.11:8000 on the floor network
      funnelUrl: String,                                       // today's ROBOT_ARM_BASE_URL for Set 1
      keyHash: { type: String, select: false },                // hash of this Pi's own key, filled later
      keySetAt: Date
    },
    cameras: [{ name: String }],                               // 'external' today; not tied to the Pi
    controls: [{ kind: String, name: String, gpio: Number, pin: Number }],
    runnerDeviceId: String,                                    // ot2-<slot>-steprunner
    legacy: { settingsId, homeId, leaseId, endpointId, deviceEventId }, // Set 1 only
    active: { type: Boolean, default: true },
    createdBy: { _id: String, username: String },
    updatedBy: { _id: String, username: String }
  },
  { timestamps: true }
);
```

`controls[].kind` is a plain string (`'solenoid'`, `'conveyor'`, later kinds), so a new kind needs no schema change.
`gpio` is the Broadcom GPIO number; `pin` is the physical header pin, fixed by the Pi's 40-pin header (`$lib/robot-arm/header-pins`).

Set 1's controls:

| Kind | Name | GPIO | Physical Pin |
| --- | --- | --- | --- |
| `solenoid` | Bottom Solenoid (A) | 17 | 11 |
| `solenoid` | Top Solenoid (B) | 27 | 13 |
| `conveyor` | Conveyor Belt | 22 | 15 |

Rules it follows:
- `_id` is a nanoid string; no ObjectId anywhere.
- Every subdocument has `_id: false`.
- Writes go through one service that audits each change.
- The Pi's key is never stored in plain text; `armPi.keyHash` holds its hash (Decision 2), `select: false`.

### Indexes

| Collection | Index |
| --- | --- |
| `robot_arm_sets` | `{ 'opentron.robotId': 1 }` unique |
| `robot_arm_sets` | `{ 'armPi.deviceId': 1 }` unique |
| `robot_arm_sets` | `{ number: 1 }` unique |
| `robot_arm_moves` | `{ setId: 1, at: -1 }`, `{ setId: 1, servo: 1, at: -1 }`, `{ setId: 1, device: 1, at: -1 }` (one Set's device page and sync cursors) |
| `robot_arm_chute_scans`, `robot_arm_changes`, `robot_arm_test_runs` | `{ setId: 1, at: -1 }` |
| `robot_arm_verified_runs` | `{ setId: 1, startedAt: -1 }` |
| `robot_arm_runs` | `{ setId: 1, status: 1, createdAt: -1 }` |
| `robot_arm_poses`, `robot_arm_move_sets`, `robot_arm_sequences` | `{ setId: 1, archivedAt: 1, name: 1 }` |
| `robot_arm_camera_presets` | `{ setId: 1, cameraName: 1, archivedAt: 1, createdAt: -1 }` |
| `robot_arm_tag_calibrations`, `robot_arm_pose_calibrations` | `{ setId: 1, cameraName: 1, status: 1 }` |

Indexes are not created on boot.
After each model change, run `npx tsx --tsconfig tsconfig.json scripts/ensure-indexes.ts` to report, then `--apply`.
Never run `syncIndexes()`.
Build the `robot_arm_moves` indexes in a quiet hour; it is the largest arm collection.

## How Each Piece Becomes Per-Set

### The Zero-Downtime Rule

Set 1 keeps every legacy singleton id.
New Sets get keyed ids.

| Singleton | Set 1 Keeps | Set N Uses |
| --- | --- | --- |
| Settings | `'default'` | `<setId>` |
| Home | `'home'` | `<setId>` |
| Motion lease | `'arm'` | `arm:<setId>` |
| Tunnel endpoint | `'tunnel'` | `tunnel:<setId>` |
| `DeviceEvent` id | `'robot-arm-pi'` | `armPi.deviceId` |

This avoids a migration window.
An old server instance and a new one both use `'arm'` for Set 1, so no two movers can overlap during a deploy.

### Pieces

| Piece | Per-Set Form |
| --- | --- |
| Pi client | `armClient(set)` returns the same method set with the Set's routes, key and caches. `robotArm` stays as `armClient(Set 1)` until every caller is moved; it resolves Set 1 per call (cached 5 min, 5 s after a failed lookup) and falls back to env with no row. |
| Settings | One `arm_wax_fill_settings` document per Set (Step 3, done 2026-12-10): Set 1 keeps `'default'`, Set N's is keyed by its `_id`. `getSettings(set)`, `saveSetup(user, input, set)`, `getStepRunOptions(set)`. A Set's Setup before its first Save takes the Set's Opentron as its robot. |
| Motion lease | `claimArmMotion({ set, ... })` (done 2026-12-10): Set 1 keeps `'arm'`, Set N uses `arm:<setId>`. Step Program runs claim their robot's Set's lease. A claim without `set` is the default Set's. |
| Run holder | `deriveArmHolder(set)` filters `robot_arm_runs` by `setId`; Set 1 = its id or missing (done 2026-12-10). The session webhook does not stamp `setId` yet, so every run is Set 1's. Stop (`stopArm(user, set)`) and `/api/robot-arm/session` use the picked Set. |
| Home | `getHome(set)` / `saveHome(user, raw, set)` (done 2026-12-10): Set 1 keeps `'home'`, Set N's is keyed by its `_id`. Before its first Save a Set falls back to its own newest tag calibration; Set 1 also reads calibrations from before Sets. |
| Poses, move sets, sequences | Stamped with `setId` (Step 6, done 2026-12-10, `$lib/server/robot-arm-teach-scope`); Set 1 also reads rows without `setId`. Teach follows the picked Set. Import From Another Set makes an independent copy of a move set and its poses, since encoder steps differ per arm; it never plays. |
| Camera presets, AprilTags and calibrations | Stamped with `setId` (Step 6, done 2026-12-10, `$lib/server/robot-arm-set-data`); camera names and tag ids only need to be unique within a Set. Calibrate follows the picked Set. |
| Recordings and the R2 trash | Rows stamped with `setId` (done 2026-12-10); R2 keys get a `<setId>/` prefix for new Set N uploads; Set 1 keeps today's keys; existing objects never move. Maintenance Control lists, trashes and recovers the picked Set's recordings on its Pi. |
| Recording Cleanup | Per Set (done 2026-12-11). The list, open, Save, Re-Split and Archive read the picked Set's drafts only. Read Arm, Move Arm and Save To Pi use that Set's Pi. Send To Animate makes poses and a move set stamped with that Set; pose names are unique within it. The Overlay reads and writes the picked Set's recordings. |
| Verified runs | Per Set (done 2026-12-11). A run starts on the picked Set: its move set, its pose references, its arm, its lease. The run is stamped with that Set. Next and Stop use the run's own Set, not the picker. If that Set cannot be read, Next refuses and Stop goes to the picked Set. One run at a time per Set. Capture and Check use the picked Set's Pi. |
| Conveyor and solenoids | Per Set (done 2026-12-11). Status, Pulse, Stop, Force Off and Test Fire go to the picked Set's Pi. The default pulse is saved on that Set's Setup. Audit rows name that Set's Pi device id. The Solenoids card syncs that Set's GPIO events. |
| Torque and Stop | Per Set (done 2026-12-11). Torque on Run, Teach and Maintenance reads and writes the picked Set's arm. Stop goes to the picked Set's arm. If the Set cannot be read, both go to the default Set's arm, as before Sets. |
| Thermal and depth mode | Per Set (done 2026-12-11). The camera card reads the picked Set's Pi. Thermal episodes go under that Set's Pi device id. |
| Movement Log arm reads | Arrival and Pose Saved rows read the picked Set's arm and carry its `setId` (2026-12-11). |
| Maintenance tests | Per Set (done 2026-12-11). Every test runs on the picked Set, including Return Home, Home Check, Depth Sanity and Camera Preset Readback, which read that Set's Home, calibrations and presets. |
| Logs (moves, changes, chute scans, GPIO events, video log, tests, verified runs) | Every write stamps `setId` (Step 4): Pi calls with the called Set, OT-2 rows with their OT-2's Set, the rest with the default Set. Reads filter by the picked Set (done 2026-12-10, `$lib/server/robot-arm-set-logs`): Movement Log page, Load More, sync and window counts; Change Log; Tests; the chute scan warning and Close; History; `activeVerifiedRun(set)`. OT-2s in no Set (R04, B14) do not show in the Robot Arm Movement Log. `/api/robot-arm/moves?set=<id or number>`; left out, every row. A row without `setId` follows Rows Written Before Step 4. |
| Inbound Pi calls | The Pi sends `x-arm-device: <deviceId>` and signs with its own key (`arm-pi-auth.ts`, `services/robot-arm/PI_IDENTITY.md`). BIMS takes the Set from the key that signed. The shared key can only be Set 1: a missing header means Set 1 while one Set exists. Built 2026-12-10, not installed on the Pi yet. Every Pi call signs, the session webhook too, and `armPi.authMode` makes a Set signed-only without an env change (2026-12-11). |
| Runner link | `getRunnerArmLink(robotId)` filters runners by the picked Set's Opentron (done 2026-12-10). |
| Quiet and Recover | Take the picked Set (done 2026-12-10): Quiet asks that Set's Pi; Recover stops that Set's arm (`recoverArm(user, set)`). |
| Cable link | `armLinkFor(robot)` goes through the Pi of the robot's Set, with one 20 s status cache per Pi; a robot in no Set keeps the default Set's Pi and the `'default'` Setup (done 2026-12-10). |
| Endpoint and device id | `setKeys(set)`: Set 1 keeps `'tunnel'` and `'robot-arm-pi'`, Set N uses `tunnel:<setId>` and its `armPi.deviceId`. The tunnel registration route writes the calling Pi's row (2026-12-10). |
| Step Program runs | Per robot, with the per-Set lease. The grab, withdraw and fail animations resolve from the run's Set (its Opentron's Set) (2026-12-11). A robot in no Set reads every Set's library, as before Sets. Arm line offsets are per robot already. |

## How The Robot Arm Page Picks A Set

Built 2026-12-10 (Step 7):

- The robot menu on the Run and Stage Calibration cards is the Set picker. It lists Sets by name.
- With one Set the menu holds that one Set, and the bar still shows its Opentron's name.
- With no Set row the menu is the old robot list (`switchRobot`), so a database without the seed behaves as before.
- The pick is the `bims_arm_set` cookie (`switchSet`, `$lib/server/robot-arm-set-picker.ts`); a missing or stale cookie means the default Set.
- Every load and action on those pages reads the Set through `selectedRobotArmSet(cookies)`.
- The layout's Pi calls (`preflight`, `listCameras`, `getThermal`), its connection log and the `/api/robot-arm/arm-link`, `/quiet`, `/ot2-link` and `/cameras/stream-url` routes use the picked Set.
- Maintenance (Control, Jog, Sync Zero, Tests, Cleanup, Change Log, Movement Log) uses the picked Set (2026-12-10, Tests and Cleanup finished 2026-12-11). Jog and the tests that move the arm hold that Set's lease.
- Torque, Stop, Thermal and the depth mode on every arm page use the picked Set (2026-12-11).
- Teach, Calibrate (Home, Arm, racks) and Maintenance follow the picked Set too (Step 6, 2026-12-10); none has a picker of its own.

The cookie holds a choice of view, not a setting, so it does not conflict with "settings stored in BIMS with Save".
The user may still prefer path segments (`/robot-arm/set-2/run`); that moves every arm route.

## What Stays On The Default Set

Each of these has no Set to follow yet.

| Piece | Why |
| --- | --- |
| Torque back on after a play's `replay.stop` webhook (`holdAfterReplayStop`) | The Pi's webhook names no Set. It acts on the default Set's arm. |
| Arrival rows from the `replay.stop` webhook | Same webhook. The Arrival row from the page's own end of the play is per Set. |
| Session rows in `robot_arm_runs` | The webhook does not stamp `setId`, so every session is Set 1's. |
| Datasets on Maintenance Control | `robot_arm_datasets` has no `setId`. |
| Solenoid and conveyor pin numbers | They come from `SOLENOIDS` and `CONVEYOR_FIRE`, which match Set 1's `controls[]`. A Set wired to other pins needs its play paths and Test Fire to read `controls[]`. |
| A call that leaves `set` out | It means the default Set, which is Set 1 today. |

Set 1 reads every row without `setId` as its own; Set N reads only its own id (number 1 is Set 1).

## Per-Set Addressing On The Floor Network

Planned network: every arm Pi and the floor server on one Ethernet switch, behind a small router.
Each OT-2 is cabled to its own arm Pi over USB.

| Link | Address | Notes |
| --- | --- | --- |
| Router LAN | e.g. `10.42.0.1/24` | DHCP with fixed reservations |
| Floor server | `10.42.0.2`, also `bims-floor.<tailnet>.ts.net` | LOCAL-FIRST-1-C |
| Set N arm Pi, `eth0` | `10.42.0.1N` (Set 1 = `.11`) | Reserved by MAC on the router |
| OT-2 ↔ arm Pi cable | Pi `eth1` = `169.254.42.1`, OT-2 link-local | The same on every Set; each cable is point to point |
| Step runner → arm Pi | `http://169.254.42.1:8000` | Unchanged |
| Step runner → BIMS | Floor server, then Vercel | LOCAL-FIRST Phase 2 |

Route order per Set:

| Caller | Route Order |
| --- | --- |
| Floor server BIMS | `lanUrl`, then the tunnel, then the Funnel |
| Vercel BIMS | The tunnel, then the Funnel (it cannot reach the LAN) |
| Floor browser video | `lanUrl` first in the race the camera panel already runs |
| Office browser video | The tunnel or the tailnet, as today |

Each Pi runs its own `arm_tunnel.py` and Funnel, and registers with its `deviceId`.
The floor server reaches each Pi directly, so LOCAL-FIRST Phase 5 (arm Pi to the floor) needs no extra design.

### Floor-First Routes As Built (Step 9)

Built 2026-12-10 in `src/lib/server/robot-arm-floor-routes.ts`. It stays off until both switches below are set.

1. **The floor switch.** `BIMS_ROLE=floor` in the floor server's env marks it as the floor server, the same switch LOCAL-FIRST-1-C names. Vercel never counts as the floor server, even with the variable set (`VERCEL` wins). Dev and Vercel leave it unset.
2. **The Set's address.** `robot_arm_sets.armPi.lanUrl`, e.g. `http://10.42.0.11:8000`. Set 1 is seeded with `null`. Nothing writes it yet; it is set by hand once the router reservation exists.
3. **Pi client.** `armTarget(set)` carries `lanUrl` only when both switches are on. `armRoutes` then puts the LAN in front of today's tunnel and Funnel order, ahead of the last good route.
4. **Failing fast.** Before a LAN request, a TCP connect to the Pi's port is tried for 800 ms. Nothing is sent on it, so a dead LAN costs at most 800 ms and is safe even for motion commands. A good probe is trusted for 10 s; a failed probe or a failed LAN request takes the LAN out for 30 s.
5. **Retries.** A LAN request that fails before sending moves on to the tunnel, then the Funnel, in the same call; the LAN is not tried again in that call. A motion command that fails mid-request is not resent, as on every route today. Each attempt is still signed afresh.
6. **Camera.** On the floor server, `/api/robot-arm/cameras/stream-url` lists the Set's `lanUrl` first in `origins`; the panel's existing race keeps the fastest. Only the floor server lists it, so office browsers and Vercel never see a LAN address.
7. **Set 1 today.** No `BIMS_ROLE`, no `lanUrl`: every route is exactly as before. Unit tests: `robot-arm-client.floor.test.ts`, `robot-arm-floor-routes.test.ts`, `cameras/stream-url/server.test.ts`.

To turn it on: reserve the Pi's address on the router, write that Set's `armPi.lanUrl`, set `BIMS_ROLE=floor` on the floor server's BIMS, and restart it.

If floor browsers load BIMS over `https://bims-floor.<tailnet>.ts.net`, an `http://` LAN camera origin is mixed content and the browser refuses it; the race then keeps the tunnel. The camera gains from the LAN only once the Pi serves `https` on the LAN or floor pages are served over `http`.

## Migration Of Today's Set Into Set 1

1. `scripts/seed-robot-arm-set.ts` creates Set 1 from what exists today (report by default, `--apply` to write):
   - Names from the user: Set "Robot 3 B07 Set", Opentron "Robot 3 B07", arm "Robot 3 B07 Robot Arm", Pi "Robot 3 B07 Robot Arm Pi".
   - `opentron.robotId` = Robot 3 B07 (`2vIu0fzsbqzkZ7_Zjj3h2`), checked against `arm_wax_fill_settings.default.robotId`.
   - `armPi.funnelUrl` from `ROBOT_ARM_BASE_URL`.
   - `armPi.deviceId = 'robot-arm-pi'`, `hostname = 'alejandrospi3'`.
   - `controls` from `SOLENOIDS` and `CONVEYOR_FIRE` in `$lib/robot-arm/animation`, as in the table above.
   - `runnerDeviceId` from the B07 runner row.
   - `legacy` ids as in the table above.
   - `cameras` from the camera names on presets and tag calibrations (`external`).
   - No key material: `armPi.keyHash` stays empty.
2. The client reads Set 1 with a fallback to today's env and `'tunnel'` row, and Set 1 keeps both, so the script is safe to run at any time.
3. Every later step reads "missing Set" as Set 1, so old rows and old Pi builds keep working.
4. Old log rows are never rewritten: the log collections are immutable. Rows written before Step 4 keep no `setId` for good, and every reader applies the rule below.

### Rows Written Before Step 4

Decided 2026-12-10: no backfill, because the logs are immutable.

| Collection | A Row Without `setId` Belongs To |
| --- | --- |
| `robot_arm_moves`, no `robot` (arm, GPIO, video, link rows) | Set 1 |
| `robot_arm_moves`, `robot._id` = Set 1's OT-2 (B07) | Set 1 |
| `robot_arm_moves`, `robot._id` = any other OT-2 | No Set |
| `robot_arm_changes`, `robot_arm_chute_scans`, `robot_arm_test_runs`, `robot_arm_verified_runs` | Set 1 |

A reader filtering by Set (Step 7) asks for `setId = <id>` or, for Set 1 only, `setId` missing plus the row rule above (`setLogFilter`, `setMoveFilter` in `$lib/server/robot-arm-set-logs`).
So Set 1's Movement Log no longer shows the commands of an OT-2 in no Set (R04, B14); `/api/robot-arm/moves` without `set` still does.

## Ordered Step Plan

Each step ships alone.
Set 1 keeps working after every step.

| Step | Change | Set 1 Effect |
| --- | --- | --- |
| 0 | Land the Protocol-mode removal and the audit's Low PRs | Less single-arm code to convert |
| 1 | `RobotArmSet` model, indexes, seed script for Set 1 (done 2026-12-10) | None |
| 2 | `getRobotArmSet()` resolver and `armClient(set)` factory; `robotArm` resolves Set 1, falling back to env with no row; module caches keyed by set id (done 2026-12-10) | None |
| 3 | Keyed singletons with legacy ids: settings, Home, lease, endpoint, `DeviceEvent` id (done 2026-12-10) | None |
| 4 | `setId` on log collections (moves, changes, chute scans, test runs, verified runs); writes stamp it; indexes; no backfill, old rows follow the rule in Rows Written Before Step 4 (done 2026-12-10) | None |
| 5 | Pi identity: `ARM_DEVICE_ID` env and the `x-arm-device` header via an install script; BIMS maps it, missing means Set 1; per-Pi keys (built 2026-12-10, Pi install pending) | None |
| 6 | `setId` on poses, move sets, sequences, camera presets, calibrations, recordings; "Import From Another Set" (done 2026-12-10) | None |
| 7 | Robot Arm Set picker in the Run and Stage robot menus; Quiet, Recover, arm-link and stream-url take the Set (done 2026-12-10) | The robot menu lists Set 1 instead of every OT-2 |
| 8 | Bring up Set 2: build its Pi from the install recipe, register it, start its runner, calibrate, import move sets | Set 1 untouched |
| 9 | Floor network: `lanUrl` per Set, floor-first route order (code done 2026-12-10, off until `BIMS_ROLE=floor` and a `lanUrl` are set) | None until then; then a faster route for Set 1 |
| 10 | Retire `ROBOT_ARM_BASE_URL` once Set 1's `funnelUrl` is read from Mongo for a week | None |

Steps 3 and 4 may swap.
Step 8 is the first step that needs new hardware.

## Decisions For The User

1. **Name:** decided 2026-12-10: **Robot Arm Set** (code `RobotArmSet`, `setId`, collection `robot_arm_sets`), renamed the same day from Robot Arm Setup. Not Line, Bay, Cell or Setup.
2. **Pi keys:** decided 2026-12-10: each Pi gets its own key, stored in BIMS per Robot Arm Set. The key works both ways: each Pi knows it is talking to BIMS, and BIMS knows which Pi is calling.
3. **Move set library:** decided 2026-12-10: a copy per arm. An arm can import another arm's move set as a starting point, then it is edited for that arm.
4. **Set picker:** built as a cookie in Step 7; keep it, or a path segment per Set?
5. **Settings split:** is every Setup field per Set, or should any stay shared (gate volumes, channels, step-run options)?
6. **Floor addresses:** confirm the subnet and the `.1N` reservation scheme with whoever sets up the router.
7. **Floor server box:** decided 2026-12-10: the Mac, for now.
8. **The unused `robot_arms` registry:** drop it (audit B6) rather than reuse it? Its unique `role` allows only one follower.

## Risks

| Risk | Mitigation |
| --- | --- |
| Two server versions use different lease ids during a deploy | Set 1 keeps `'arm'` forever |
| A Pi without the identity header is mistaken for another Set | Missing header means Set 1 only while one Set exists; once Set 2 exists, a missing header is refused |
| Recording names collide across Pis | `setId` on trash and archive rows; R2 prefix for new uploads |
| Set 2's encoder steps differ from Set 1's | Never play a Set 1 move set on Set 2 without an import and a check run |
| Large index builds on `robot_arm_moves` | Build in a quiet hour; `ensure-indexes.ts` reports first |
