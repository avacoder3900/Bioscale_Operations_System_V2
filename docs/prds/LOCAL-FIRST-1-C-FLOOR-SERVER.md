# LOCAL-FIRST-1 C — The Local Floor Server

Design written 2026-12-04. Part of [LOCAL-FIRST-1](LOCAL-FIRST-1-SCOPE.md). Uses the numbers in [B — The Floor's Traffic](LOCAL-FIRST-1-B-TRAFFIC.md).

This is a design only. Nothing was built, bought or installed.

Protocol mode and production stay exactly as they are until Alejandro approves a phase.

## Short Answer

The floor server is one small x86-64 mini PC on the floor's network.

It runs a Linux build of BIMS from this same repo, with only the floor endpoints switched on.

It runs its own MongoDB, as a one-node replica set.

It is not the OT-2 Pi. The OT-2 Pi is a 32-bit Pi 3 with 903 MB shared with the robot server.

Each record has exactly one owner at a time: the floor or the cloud.

The floor sends its changes up through a numbered outbox, the same pattern as the step runner's journal.

The cloud sends reference data down through a change stream.

The first phase serves only the step runner on B07. Protocol mode is not touched until a later, separate approval.

## Can It Run On The OT-2 Pi?

No. B measured B07 on 2026-12-04.

| Need | B07 Has | Verdict |
| --- | --- | --- |
| 64-bit CPU for current MongoDB | 32-bit ARMv7 (`armv7l`) | Fails |
| Its own memory | 903 MB, no swap, shared with the robot server | Fails |
| A writable, lasting system disk | Root is 282 MB, full, read-only, replaced by a robot update | Fails |
| Disk for data | 10.6 GB free on `/data` | Enough |
| Independence | Every floor machine would depend on one robot | Fails |

The OT-2 Pi keeps doing what it does well: running its own step program and journaling it.

## Hardware

### Options

| Option | CPU | Memory | Verdict |
| --- | --- | --- | --- |
| New mini PC (Intel N100/N150 class) | x86-64 | 16 GB | Recommended |
| Raspberry Pi 5, 8 GB, with an NVMe hat | 64-bit ARM | 8 GB | Possible; ARM builds and SD/NVMe wear add risk |
| Arm Pi (`alejandrospi3`) | Pi 5, 64-bit | 2 GB, 1.2 GB free | No: runs hot, no fan, already runs video and the arm |
| The workstation that runs `localhost:5176` | Windows | Shared | Prototype only |
| An OT-2 Pi | 32-bit Pi 3 | 903 MB shared | No |

### Recommended Machine

| Item | Spec | Why |
| --- | --- | --- |
| Box | Fanless or quiet mini PC, Intel N100/N150 | x86-64 runs the same Node and MongoDB builds as everywhere else |
| Memory | 16 GB | MongoDB's cache plus Node with room to spare |
| Disk | 512 GB NVMe | The working set is under 10 GB; space for backups and logs |
| Network | Wired gigabit Ethernet to the floor switch | No Wi-Fi drops; the Pis are on the floor's network |
| Power | A small UPS, with USB shutdown signal | A power cut must not tear the database or the outbox |
| Backup Disk | A USB drive, always plugged in | Nightly local copy, works without the internet |

Buying it needs Alejandro's approval.

### Why Not The Workstation's Live Dev Server

The live server at `localhost:5176` runs `vite dev`, not a production build.

It restarts on every master push and reloads open pages.

It runs on a Windows workstation that people also use for development.

It talks to the production Atlas database directly, so it saves no database trips.

It is still a good place to try Phase 1's mirror code before any hardware arrives.

## Software On The Floor Server

| Layer | Choice | Notes |
| --- | --- | --- |
| OS | Ubuntu Server 24.04 LTS | Security updates on, kernel updates on a set day |
| Database | MongoDB Community, the same major version as the Atlas cluster | Check Atlas's version before buying; one-node replica set, so change streams and transactions work |
| Runtime | Node 22 LTS | The same major version Vercel builds with |
| App | BIMS from this repo, built with `@sveltejs/adapter-node` | Same service code as the cloud, so Check Cart and event effects behave the same |
| Mode Switch | `BIMS_ROLE=floor` | Turns on only the floor routes; every other route answers 404 |
| Process | systemd units: `bims-floor`, `bims-floor-sync`, `bims-floor-updater` | Restart on failure |
| TLS | Tailscale certificate for `bims-floor.<tailnet>.ts.net` | Floor machines already use the tailnet |

### How One Repo Builds Both

`svelte.config.js` picks `adapter-node` only when the build sets `BIMS_TARGET=floor`.

Vercel never sets it, so the Vercel build is unchanged.

`hooks.server.ts` refuses every route not on the floor allowlist when `BIMS_ROLE=floor`.

The allowlist grows one phase at a time.

### Two Databases In One Process

The floor build opens its local MongoDB as its only database.

It never writes to Atlas directly. Every change to the cloud goes up through the outbox and the cloud's own API.

So the cloud's sacred middleware, permission checks and audit rules still run on every cloud write.

## Who Owns What

### The Rule

A record is either cloud-owned or floor-owned. Never both.

Only the owner may change it.

The other side holds a read-only copy.

Ownership moves only by a handover that both sides record.

### Collections

Phase is when the collection first appears on the floor server.

| Collection | Owner | On The Floor | Direction | Phase |
| --- | --- | --- | --- | --- |
| `step_programs` | Cloud | Read-only copy | Down | 1 |
| `arm_wax_fill_settings` | Cloud | Read-only copy | Down | 1 |
| `arm_wax_fill_calibrations` | Cloud | Read-only copy | Down | 1 |
| `tip_calibrator_fixtures` | Cloud | Read-only copy | Down | 1 |
| `labware_definitions` | Cloud | Read-only copy | Down | 1 |
| `arm_line_labware_offsets`, `robot_labware_offsets` | Cloud | Read-only copy | Down | 1 |
| `robot_arm_move_sets` | Cloud | Read-only copy | Down | 1 |
| `cartridge_records` (status `backing` only) | Cloud | Read-only copy | Down | 1 |
| `bucket_cycles`, `production_buckets` (open only) | Cloud | Read-only copy | Down | 1 |
| `step_program_runs` | Cloud in Phase 2; floor while active from Phase 3 | Copy, then owned | Down, then up | 2 / 3 |
| `step_program_runners` (heartbeats) | Floor | Owned | Up, summarised | 2 |
| `robot_arm_moves` (step runner rows) | Floor | Owned, append-only | Up | 2 |
| `audit_log` (rows made on the floor) | Floor | Owned, append-only | Up | 2 |
| `wax_filling_runs` (step mode) | Floor while its run is active | Leased | Up | 3 |
| `cartridge_records` (carts on a leased bucket pass) | Floor while leased | Leased | Up | 4 |
| `ot2_bridge_commands`, `scanner_triggers`, `scanner_events` | Floor | Owned | Up, summarised | 5 |
| `robot_link_samples` | Floor | Owned, append-only | Up, as hourly rollups | 5 |
| `users` | Cloud | Read-only copy, or not at all | Down | Decision |
| `sessions` | Floor's own | Never synced | None | 3 |

Collections not listed stay cloud-only. The floor server never sees them.

### Append-Only Records Are Easy

Movement Log rows and audit rows are only ever created.

Each has a nanoid or a fixed `_id` such as `sp-<runId>-<seq>`.

The cloud inserts them by `_id`. A duplicate key means it was already applied.

No conflict is possible.

### Changing Records Need A Lease

A lease is one row in a new cloud collection, `floor_leases`.

| Field | Meaning |
| --- | --- |
| `_id` | The scope, for example `run:<stepRunId>` or `bucketPass:<bucketCycleId>` |
| `owner` | `cloud` or `floor:<floorId>` |
| `epoch` | A number that goes up by one at every handover |
| `grantedAt`, `releasedAt` | When it moved |
| `releaseSeq` | The floor outbox seq that the release waits for |

Every floor change carries the scope's epoch.

The cloud refuses a change whose epoch is not the current one. It parks it for review, like the runner's `.rejected` journals.

### Handing A Record To The Floor

1. The floor asks the cloud for the lease, for example at Start Run.
2. The cloud checks that no one else holds it, raises the epoch, sets `owner: floor:<id>` and writes an audit row.
3. The cloud's pages then refuse edits to those records with "Held By The Floor".
4. The floor receives the current copy and the epoch, and starts changing it.

If the internet is down, the floor cannot take a new lease. Leases held already keep working.

### Handing It Back

1. The floor finishes, for example the run reaches a terminal state.
2. The floor writes a `release` entry into its outbox with the scope and epoch.
3. The cloud applies every earlier outbox entry first, because it applies in seq order.
4. When it reaches the `release` entry, it sets `owner: cloud` and raises the epoch.

So the cloud never takes a record back while floor changes to it are still in flight.

### Taking It Back By Force

An admin can press **Reclaim From Floor** in the cloud, for example when the floor server is dead.

It raises the epoch and writes an audit row with a reason.

Any floor change with the old epoch that arrives later is parked, not applied.

There is no time-based expiry. A slow link must never hand a running run to the cloud on its own.

### Sacred And Finalized Records

The floor never holds a lease on a finalized record.

A lease request for one is refused.

Finalizing is done by the owner. If the floor finalizes, it is the last change before its `release`.

Corrections to a finalized record are made in the cloud only, as today.

### Audit Rows

Every floor mutation writes an `audit_log` row in the same local transaction as the change.

Each row keeps its floor time and gains `origin: floor:<floorId>`.

The rows go up through the outbox like any other change.

## The Sync

### Up: The Outbox

The floor's outbox is the step runner's journal, moved into MongoDB.

| Runner Journal (Today) | Floor Outbox |
| --- | --- |
| `journal-<runId>.jsonl`, one line per event | `floor_outbox` collection, one document per change |
| `seq` from a counter in the journal | `seq` from a counter document, taken in the same transaction as the change |
| `uploadedThrough` in a state file | `uploadedThrough` in `floor_sync_state` |
| Batches of up to 200 | Batches of up to 200 |
| BIMS keeps `appliedThroughSeq` per run | The cloud keeps `appliedThroughSeq` per floor in a new `floor_sync_state` |
| Effects idempotent, applied in seq order | The same |
| A permanent refusal parks the journal | A permanent refusal parks that entry and stops the queue for its scope only |

Each outbox entry is `{seq, at, scope, epoch, kind, payload, schemaVersion}`.

`kind` is a domain action, not a raw database write. Examples: `runner_events`, `cart_attached`, `run_ended`, `audit`, `release`.

The cloud applies each kind with the same service functions it uses today. For example, `runner_events` calls `runnerEvents`.

The route is `POST /api/agent/floor/sync`, with a key that only the floor holds.

### Ordering

The floor uploads in seq order, one batch at a time.

The cloud applies in seq order and records the highest seq whose effects landed.

A failed effect stops the batch there. The retry starts after the last applied seq.

### Idempotency

Every entry is safe to apply twice, the same way `runnerEvents` is today.

Inserts use fixed `_id`s. Updates are conditional or use `$max` and `$addToSet`.

### Version Skew

Each entry carries `schemaVersion`.

The cloud parks an entry whose version it does not know.

Deploys go to the cloud first, then the floor. So the cloud always knows the floor's entries.

### Down: The Mirror

The floor keeps read-only copies of the cloud-owned collections it needs.

`bims-floor-sync` follows an Atlas change stream on those collections and saves its resume token.

A full compare by `updatedAt` runs every hour, and at start-up, to catch anything missed.

The floor build refuses any write to a mirrored collection.

The mirror reads Atlas with a database user that has a custom read-only role on those collections only.

### Why Not Two-Way Replication

MongoDB has no two-way sync between Atlas and a local server.

Atlas Device Sync is deprecated.

A raw copy of database writes would skip the cloud's sacred checks and audit rules.

The single-owner outbox keeps every cloud write going through cloud code.

## How Floor Machines Find It

| Machine | Today | With The Floor Server |
| --- | --- | --- |
| Step runner (B07) | `BIMS_BASE_URL` = Vercel | `BIMS_BASE_URL` = `https://bims-floor.<tailnet>.ts.net` |
| OT-2 bridges | `BIMS_BASE_URL` = Vercel | Unchanged until Phase 5 |
| Arm Pi | Vercel | Unchanged until Phase 5 |
| Floor browsers | Vercel | The floor address, from Phase 3 |

The name is a Tailscale MagicDNS name, so it works on the LAN and through the tailnet.

The box also gets a fixed LAN address from the router, as a second way in.

### When The Floor Server Is Down

Phase 2: the runner keeps journaling, the same as when Vercel is down today.

Check Cart takes its offline rule, skip or hold, as it does today.

Switching the runner back to Vercel is one line in its `.env` and a restart. No data is lost: the journal is still on the Pi and the cloud dedupes by `runId` and `seq`.

From Phase 3, a client never falls back to Vercel on its own. That would make two writers.

Falling back needs **Reclaim From Floor** first.

## When The Internet Is Down

### For One Hour

Runs already started keep going. They need only the LAN.

The outbox holds the changes. A step run writes about 45 KB of events per cart, so an hour is a few MB.

The office does not see the floor until the link returns, then catches up in seq order.

New step programs and calibration changes made in the cloud do not reach the floor until the link returns.

Phase 2: a new step run cannot start, because runs are still created in the cloud.

Phase 3 and later: a new step run can start on the floor, using the mirror as it was when the link dropped.

### For One Day

Everything above, for longer. The outbox stays well under 1 GB.

New leases cannot be granted. Only buckets the floor already holds can be filled.

Carts scanned in during the outage stay as floor-made records until the link returns (Phase 6 only).

The floor status card in the cloud shows the floor as offline, with its last sync time.

If the floor server dies during the outage, the step runner's own journal still holds every run event for 14 days.

## How The Office Sees The Floor

The cloud keeps a copy of every floor change, a second or two behind while the link is up.

The cloud pages read that copy, so reports and history work as today.

For live views, the floor also sends a small live snapshot every 2 s: each active run's status, current steps and link states.

The snapshot overwrites one row per run. It is not journaled.

An office action on a floor-owned record becomes a request sent down to the floor, for example Stop on a step run.

The floor applies it and the result comes back up through the outbox.

A new **Floor Server** card on the Robots board shows: online, last sync, outbox depth, oldest unsent change, mirror lag, disk and the deployed commit.

## Security

| Item | Design |
| --- | --- |
| Network | Listens on the tailnet and the floor LAN only; no Cloudflare tunnel, no public port |
| Firewall | `ufw`: 443 from the tailnet and the floor subnet; SSH from the tailnet only |
| Floor Keys | Its own agent key for floor machines, separate from Vercel's `AGENT_API_KEY` |
| Floor To Cloud | A `FLOOR_SYNC_KEY` that works only on `/api/agent/floor/*` |
| Atlas | A read-only user limited to the mirrored collections; no write credential on the box |
| Secrets | In a root-only `.env`; never in the repo, never in logs |
| Disk | Full-disk encryption (LUKS), unlocked by TPM, since it holds cart records |
| Users | Decision: mirror password hashes for local login, or log in through the cloud and keep floor sessions |
| Updates | Signed build artifacts from GitHub only (see Deploys) |

Rotating a floor key never touches the Vercel keys, and the reverse.

## Backups

The cloud is still the system of record. Almost all of the floor's data is a copy of it.

Only two things exist nowhere else: the outbox entries not yet applied, and live state.

| Copy | When | Where | Restores |
| --- | --- | --- | --- |
| Outbox and floor-owned collections | Every 15 min | USB backup disk | A dead NVMe |
| Full `mongodump` | Nightly | USB backup disk and the R2 bucket | A dead box |
| Step runner journals | Always, 14 days | The OT-2 Pi's `/data` | Every step run event, independently |
| Mirror | Not backed up | Rebuilt from Atlas | Everything cloud-owned |

A full restore is: new box, install, restore the last dump, then the cloud's `appliedThroughSeq` tells the floor where to resume.

## Monitoring

The floor posts a heartbeat to the cloud every 60 s.

It carries: build commit, uptime, outbox depth and oldest entry, mirror lag, disk free, memory, MongoDB state and UPS state.

| Alert | When |
| --- | --- |
| Floor Offline | No heartbeat for 5 min |
| Sync Behind | Oldest unsent entry older than 10 min while the floor is online |
| Entries Parked | Any parked outbox entry |
| Mirror Behind | Mirror lag over 5 min |
| Disk Low | Under 20% free |
| On Battery | The UPS reports mains lost |

The floor also serves its own status page on the LAN, so the floor can see it while the internet is down.

## How Deploys Reach It

The rule stays: every deployment comes from a GitHub commit. Nobody builds by hand, and nobody runs `npm run build` on a workstation.

1. A push to master starts a GitHub Actions job on Linux.
2. The job builds the floor bundle with `BIMS_TARGET=floor` and attaches it to the commit as an artifact with its sha256.
3. `bims-floor-updater` checks for a newer master build every 60 s.
4. It waits while any run is active on the floor, as the live dev server's updater does today.
5. It downloads the bundle, checks the sha256, unpacks it next to the old one and switches over.
6. It checks `/api/floor/health`. On failure it switches back to the old bundle.
7. It reports the deployed commit in its heartbeat, and the cloud keeps a deploy row per commit.

Vercel's build and deploy are unchanged.

Each floor deploy also gets a `progress.txt` entry, the same as a Vercel deploy.

### Indexes

Indexes are not created on boot, on the floor either.

`scripts/ensure-indexes.ts` gains a target flag for the floor database. It runs as a deploy step on the floor, report first, then apply.

The new cloud collections, `floor_leases` and `floor_sync_state`, follow the usual rule: report, then `--apply` by hand.

## Phases

Each phase is useful on its own and can be undone.

Protocol mode does not change in Phases 0 to 4.

| Phase | What Changes | Useful Because | To Undo |
| --- | --- | --- | --- |
| 0 | No new machine: Workstream A (Pre-fetched Check Cart), long-polls that wait on a change stream | Removes the last blocking trip of a step run; cuts about 50,000 Atlas operations an hour | Turn the option off; revert the commit |
| 1 | Buy and set up the box. Mirror only. Nothing points at it | Proves the mirror, the deploy path and the monitoring with zero risk | Unplug it |
| 2 | B07's step runner points at the floor. The floor answers assignment, control and Check Cart, and relays events up | A step run never leaves the LAN; Check Cart answers in milliseconds | Point the runner's `.env` back at Vercel |
| 3 | Step runs are created and owned on the floor. The Run tab's step panel is served from the floor | Start, Pause, Stop and the live view work with the internet down | Reclaim; floor browsers use Vercel again |
| 4 | Bucket passes on the arm line are leased to the floor. Cart changes are made locally | Fill decisions use the real cart state, not a pre-fetched copy | Release the leases; Check Cart goes back to the cloud |
| 5 | Separate approval. The OT-2 bridges and the arm Pi point at the floor: command queue, trigger poll, heartbeats, link samples, Movement Log | Removes the largest polls from Vercel and Atlas | Point their `.env` back at Vercel |
| 6 | Separate approval. Protocol-mode Run tab, scan-in and CV ingest on the floor | The whole floor runs local | Per piece, as above |

### Phase 2 In Detail

The step runner does not change. Only its `BIMS_BASE_URL` does.

| Runner Call | The Floor Server |
| --- | --- |
| `GET assignment` | Answers from its mirror of `step_program_runs`, which the change stream updates within a second |
| `GET control` | Same; a new control in the cloud reaches the floor within a second |
| `POST heartbeat` | Stores it locally; forwards one summary a minute |
| `POST events` | Stores the batch in the outbox and answers at once; the outbox forwards it to the cloud's existing `/events` route unchanged |
| `POST check-cart` | Answers from its mirror with the same `cartScanProblem` rules; the cloud re-checks each decision when the events arrive |

In Phase 2 the cloud still applies every run effect. The floor only stores, forwards and answers reads.

So there is still one writer for every changing record.

## Built On The iMac (2026-12-11)

The first two parts are built: the mirror and the outbox.

They run on the lab iMac's floor BIMS, not on a mini PC. The iMac already serves B07's step runner.

Branch `feat/floor-local-db`. Not merged, not deployed.

### What Runs

The floor BIMS process runs everything. There are no separate services.

The mirror and the outbox start inside it when `BIMS_ROLE=floor` and `FLOOR_MONGODB_URI` are both set.

Vercel never runs them. With either setting missing, every route works exactly as before.

### What It Mirrors

| Collection | Copy | Why |
| --- | --- | --- |
| `step_program_runs` | Active runs, without the program text | Assignment, control, Check Cart and the heartbeat read the run |
| `cartridge_records` | Status `backing` only | Check Cart reads the cart's status |
| `bucket_cycles` | Status `open` only | Check Cart refuses a cart on a pass past backing |

The other Phase 1 rows are left out. Compile and Start read them, and those stay in the cloud until Phase 3.

`production_buckets` is left out. The floor sends a skip it cannot word exactly to the cloud.

`step_program_runners` is left out. No runner route reads it. The floor keeps its own heartbeats.

A cart that leaves `backing` and a run that ends are deleted from the copy.

The program text is left out of the run copy. It is about 330 KB a run, and only the hand-out reads it.

Writes to a mirrored collection are refused in code.

### What Each Runner Call Does

| Call | On The Floor |
| --- | --- |
| `GET assignment` | Waits on the mirror; when a run is queued, the cloud hands it out |
| `GET control` | Answers from the mirror |
| `POST check-cart` | Answers fills, repeats and empty reads from the mirror; sends the decision to the cloud through the outbox |
| `POST heartbeat` | Stores it and answers at once; forwards a summary to the cloud |
| `POST events` | Stores the batch in the outbox and answers at once; forwards it in seq order |

Check Cart sends every skip it cannot word exactly to the cloud, as today.

A reagent run's Check Cart goes to the cloud. Its carts are past `backing`.

### Heartbeat Timing

The summary goes up every 45 s while idle and every 20 s during a run.

A change of state, run or acknowledged control goes up at once.

Once a minute was too slow. Start refuses a runner silent for 60 s. The Robot Arm page trusts the runner's arm link for 30 s.

### When It Falls Back

The floor answers only when its local database is up and every mirrored collection is caught up.

Otherwise each call goes to the cloud's same route over HTTPS. Since 2026-12-11 the floor never writes Atlas for the runner (Read-Only Floor below).

Events need only the local database. They go into the outbox even while the mirror catches up.

One exception: events of a run with entries still in the outbox. Those wait (503), so the cloud never applies a later event first.

### Settings

| Setting | Meaning |
| --- | --- |
| `FLOOR_MONGODB_URI` | The local MongoDB, `mongodb://127.0.0.1:27017/?replicaSet=floor`. Unset turns it all off |
| `FLOOR_MIRROR_URI` | A read-only Atlas login for the mirror. Unset uses `MONGODB_URI`, for reads only |
| `FLOOR_CLOUD_URL` | Where forwards go. Default the production BIMS |

The local database is named `bims_floor`.

### Turning It On

1. Install MongoDB Community 8.0 on the iMac. Atlas runs 8.0.
2. Start it as a one-node replica set: `mongod --replSet floor --bind_ip 127.0.0.1 --dbpath <dir>`.
3. Once: `mongosh --eval 'rs.initiate({_id:"floor",members:[{_id:0,host:"127.0.0.1:27017"}]})'`.
4. Add `FLOOR_MONGODB_URI` to the floor BIMS `.env` and restart its LaunchAgent.
5. Check `GET /api/agent/floor/status` until `mirror.ready` is true.

### Turning It Off

Remove `FLOOR_MONGODB_URI` from `.env` and restart the LaunchAgent.

Wait first until the status shows an outbox depth of 0.

### Status

`GET /api/agent/floor/status` with the agent key.

It shows each copy's lag and readiness, the outbox depth, the oldest unsent entry, parked entries, the last forward error and Check Cart disagreements.

### Still To Do

A MongoDB LaunchAgent on the iMac.

The read-only Atlas login.

Indexes on the floor database. Its collections are small for now.

## Phase 3 As Built (2026-12-11)

B07 step runs are made and run on the iMac's floor BIMS. Start, Pause, Resume and Stop work with the internet down.

Branch `feat/floor-owned-runs`, on top of `feat/floor-local-db`. Not merged, not deployed.

Only wax step runs on B07 change. Protocol mode, the bridges and the arm Pi are untouched.

### Turning It On

1. Phase 2 must be on and its status must show `mirror.ready`.
2. Add `FLOOR_OWNS_RUNS=1` to the floor BIMS `.env`.
3. Optional: `FLOOR_ID` (default `imac`) and `FLOOR_SYNC_KEY` (default the agent key).
4. Restart the LaunchAgent.
5. Open the Run page once while online. This copies B07's Start setup to the floor.

### Turning It Off

1. Wait until the status shows no held leases and an outbox depth of 0.
2. Remove `FLOOR_OWNS_RUNS` from `.env` and restart the LaunchAgent.

Without `FLOOR_OWNS_RUNS=1`, Phase 2 runs exactly as before.

Without `BIMS_ROLE=floor` and `FLOOR_MONGODB_URI`, everything is today's behaviour.

A run the floor still holds when it is turned off stays held. Take it back with Reclaim From Floor.

### Settings

| Setting | Meaning |
| --- | --- |
| `FLOOR_OWNS_RUNS` | `1` turns Phase 3 on. Anything else leaves it off |
| `FLOOR_ID` | This floor's name in the leases. Default `imac` |
| `FLOOR_SYNC_KEY` | The key for `/api/agent/floor/*`. Unset uses `AGENT_API_KEY`, on both sides |

### Start On The Floor

The floor compiles from a Start Snapshot, not from mirrored collections.

The snapshot is what the cloud's Start reads: the robot, its Set, the Run tab settings, the step run options and the compile inputs.

The compile inputs come from about ten collections: robot, labware, offsets, calibrations, poses, move sets and the tip cursor. Mirroring them all would copy far more than Start uses.

So the floor takes the snapshot with the cloud's own helpers while online. It keeps one per robot and refreshes it every 5 minutes and on every Run page load.

Offline, the same compiler and checker run on the kept snapshot.

The tip to start at is the snapshot's. A run this floor finished later wins: the floor keeps its own tip cursor.

Online, the floor takes the lease before it writes the run. A refusal stops the Start.

With no answer, the run starts with a provisional lease. The cloud makes it real when the run arrives.

### What Offline Start Skips

The robot conflict check and the wax remaining check. Both read cloud data that is not on the floor.

Reagent Start needs the internet. It says "Reagent Start Needs The Internet".

### The Lease

| Field | Meaning |
| --- | --- |
| `_id` | The scope, `run:<runId>` |
| `owner` | `cloud` or `floor:<floorId>` |
| `epoch` | 1 for a run made on the floor; + 1 at every release or reclaim |
| `releaseSeq` | The floor's release entry |

The cloud's copy of the hold is `step_program_runs.floorHeld`. The cloud's own run actions check it without another read.

A floor change is applied only when the lease is the floor's at exactly that epoch. Any other is parked in `floor_parked_entries` and never applied.

The floor writes a release entry when the run ends. It is its last entry for the run.

### What The Floor Answers For Its Runs

| Call | On The Floor |
| --- | --- |
| Start | Made in `floor_runs`, sent up as `run_created` |
| Pause, Resume, Stop, Grab Tip From | Local; sent up as `run_control` |
| Recover | Local; sent up as `run_end` |
| Runner assignment | Handed out locally; sent up as `run_assigned` |
| Runner control, heartbeat | Local |
| Runner events | Local copy moved on; sent up as before, with the epoch |
| Run page step panel | From the local copy |

### Cloud Routes

All three need `FLOOR_SYNC_KEY` or the agent key. Nothing calls them until a floor has `FLOOR_OWNS_RUNS=1`.

| Route | Does |
| --- | --- |
| `POST /api/agent/floor/lease` | Grants a lease for a run made on the floor |
| `POST /api/agent/floor/sync` | Applies outbox entries in seq order with the epoch check |
| `GET /api/agent/floor/requests` | The office's Stop requests and the runs taken back |

### The Office

Pause and Resume on a floor-held run say "Held By The Floor".

Stop becomes a request. The floor reads requests every 5 s, stops the run and reports back.

Recover on a robot with a floor-held run says "Held By The Floor".

### Sessions (Option B)

Logging in still needs the internet.

People already logged in stay logged in. The floor keeps each session the cloud confirmed, with the user minus every password field.

Offline, the floor accepts a kept session until it expires.

A session the cloud refuses is deleted from the floor.

Option A, a user mirror for offline logins, is a later Nice To Have.

### Pages Offline

The Run page, its layouts and the step panel keep their last answer in `floor_page_cache`.

Offline they show that copy. The step panel itself always reads the local run.

### Reclaim From Floor

`reclaimFromFloor` in `src/lib/server/floor/cloud-leases.ts` takes a run back: epoch + 1, the hold cleared, an audit row with the reason.

The script: `npx tsx --tsconfig tsconfig.json scripts/floor/reclaim-from-floor.ts --run <runId> --reason "..." --by <username> --apply`.

Without `--apply` it only reports.

A Reclaim From Floor button is not built. It would go on the Run page for admins, next to Recover, and ask for a reason.

### Status

`GET /api/agent/floor/status` gains `runs`: floor id, cloud online, leases held, provisional leases, leases lost, parked entries, snapshots and the last request error.

### New Indexes

Declared in the schemas. Not created: run `scripts/ensure-indexes.ts`, then `--apply`.

| Collection | Index |
| --- | --- |
| `floor_leases` | `{ owner: 1 }` |
| `floor_parked_entries` | `{ floorId: 1, parkedAt: -1 }` |
| `floor_requests` | `{ floorId: 1, status: 1, createdAt: 1 }` |

### Phase 3 Risks

An office Start on B07 while the floor is offline can overlap a floor run. Start only from the floor.

The floor's Check Cart and fresh snapshots need the mirror caught up once after each restart.

A user turned off in the cloud keeps floor access until the floor is back online.

Logout while offline is not sent to the cloud.

Offline pages show the last copy, which can be stale.

Entries go up one per sync call. A long outage drains slowly.

## Read-Only Floor (2026-12-11)

Nothing the floor does may rely on its write access to Atlas. Decided by Alejandro and Jacob.

Writes the floor needs go through locked cloud routes. Later the iMac's Atlas login becomes read-only.

### Runner Calls

The floor answers the runner first, as before.

When it cannot, the call is relayed to the cloud's same route over HTTPS. Same query or body, the runner's agent key, the cloud's status and body passed back.

The floor never runs the route's direct-Atlas code any more.

A long-poll is relayed with what is left of its wait, plus 15 s. A cloud that does not answer gets 503; the runner tries again.

Events of a run with earlier entries still in the outbox get 503, not a relay. The order stays right.

Off the floor the routes are unchanged. The code is in `src/lib/server/floor/relay.ts` and `route-gate.ts`.

### Sessions And Login

The floor never reads or writes the Session collection.

Every request's session is checked by `POST /api/agent/floor/session`. Only the session id is sent, the SHA-256 of the cookie token, never the token.

The cloud does expiry, renewal and inactive users, as for its own cookies.

The kept copy still covers the cloud being offline or slow (Option B). While it is used offline, one background check at a time keeps it honest.

A cloud that cannot be reached with nothing kept means no user, but the cookie is kept for when the cloud is back.

Login relays the username and password to `POST /api/agent/floor/login`. The cloud makes the session; the floor sets the same cookie and keeps a copy.

Offline, login is refused: Login Needs The Internet.

Logout relays to `POST /api/agent/floor/logout`. Offline it clears the cookie and the kept copy only.

The password only goes to an https cloud URL. It is never logged or stored on the floor.

### Cloud Routes

| Route | Key | Does |
| --- | --- | --- |
| `POST /api/agent/floor/session` | Floor key | Checks a session by id |
| `POST /api/agent/floor/login` | Floor key | The login page checks, rate limited, makes the session |
| `POST /api/agent/floor/logout` | Floor key | Deletes the session by id |
| `GET /api/agent/floor/writes` | Agent key | The write guard summary, floor only |

The floor key is `FLOOR_SYNC_KEY`. Once it is set, the general agent key no longer opens these routes.

POST only, bodies up to 4 KB, timing-safe key check, no secrets or passwords in logs.

The login limit counts every attempt in 15 minute windows: 10 per username, 30 per client address, 200 for the floor. It fails open, as the BIMS API limiter does.

The login checks and wording copy the login page: lastLoginAt is set and failed logins notify admins. The normal login writes no AuditLog row, so neither does this.

### Atlas Write Guard

`FLOOR_ATLAS_WRITES=log` records every write this process sends to Atlas. The write still happens.

`FLOOR_ATLAS_WRITES=refuse` refuses each such write with Atlas Write Refused On The Floor.

Unset, nothing is installed.

It is floor only. On Vercel the file is never loaded.

It sits on the MongoDB driver's Collection, under Mongoose. Model and native writes are both seen, and `$out` or `$merge` aggregates too.

Writes to the floor's own `bims_floor` database are never touched.

Each record is the collection, the op, the source and the time. The source is the request path, or the first app stack frame outside a request.

Records go to the local `floor_write_log`, kept 14 days, and the console. They never block a write.

`GET /api/agent/floor/writes?hours=24` sums them by collection, op and source.

### Proving It

1. Set `FLOOR_ATLAS_WRITES=log` on the iMac and restart the floor BIMS.
2. Run a normal day, then read `/api/agent/floor/writes?hours=24`.
3. Move each write listed behind a cloud route, or accept it.
4. Set `refuse` and run again.
5. With no refusals, make the iMac's Atlas login read-only.

### Still Writing Atlas

Floor code under `src/lib/server/floor` now writes only the local database or calls the cloud.

These still write Atlas from the floor process:

- A Run page action the floor declines (`page-gate.ts` returns null): reagent Start online, Pause, Resume and Stop of a run the cloud owns, Recover with nothing held. The page then runs the cloud's own code.
- Every page outside the Robot Arm Run page: the floor BIMS is still a full BIMS on Atlas.
- Request side writes such as the Movement Log, change log and audit rows.

The guard in log mode will list them.

### New Indexes

Declared, not created. Run `scripts/ensure-indexes.ts`, then `--apply`.

| Collection | Index |
| --- | --- |
| `floor_login_attempts` | `{ expiresAt: 1 }`, TTL 0 |

`floor_write_log` is on the floor's local database. It is pruned by age, no index needed.

### Read-Only Floor Risks

Logout while offline does not end the cloud session. It ends at its own expiry.

A user turned off in the cloud keeps floor access while the floor is offline, as before.

Refuse mode breaks every write still listed above. Use log mode first.

The login rate limit is new; the normal login still has none.

## Floor Write API (2026-12-11)

The iMac's Atlas login becomes read-only. Decided by Alejandro and Jacob.

Every write the floor still needs goes through one locked cloud route, `POST /api/agent/floor/api/<permission>`.

Each permission allows one kind of write. The device has a fixed list of them.

The main threats are bulk deletion and siphoning data. The rules below close both.

### The Rules

No permission ever deletes. Delete means archive: `archivedAt` and `archivedBy` are set.

An edit keeps the prior value of each changed field in `floor_api_history`.

One record per request, addressed by its id. The caller never sends a filter or a query.

Every call writes one AuditLog row as the acting user.

Every call is rate limited per device and permission.

Each device can be revoked on its own, at once.

Robot control (arm and Opentron moves) happens only on the Mac. Vercel shows status and video only.

### How A Call Is Checked

1. The body is JSON, at most 64 KB.
2. The device signs the call with its own Ed25519 key. The cloud holds only the public half, in `floor_devices`.
3. The signature covers the method, path, time, nonce, key id, device and a hash of the body. The time must be within 60 s.
4. Each nonce is used once. A replay is refused.
5. The permission must exist and be in the device's list.
6. The rate limit is checked.
7. The body and its `data` are checked against the permission's strict schema. Unknown keys are refused.
8. A `requestId` already done returns its stored result. Nothing runs twice.
9. `actor.sessionId` must be a live session. That user is the one audited.
10. The write, its AuditLog row and the stored result are saved in one transaction.

A bad device, key, signature, time or nonce answers 401 Unauthorized. A permission not allowed answers 403 Forbidden. No more detail is given.

Each refusal logs one line: the reason, the device and the permission. Never a key, a signature or a session id.

Refusals write nothing to the database, so a flood of bad calls costs no writes.

### The Body

```json
{ "requestId": "<nanoid>", "actor": { "sessionId": "<sha256 hex>", "userId": "u1", "username": "alice", "at": "<iso>" }, "target": { "id": "<record id>" }, "data": { } }
```

`requestId` is the idempotency key. Results are kept 14 days.

The same `requestId` with other content is refused: Request Id Reused.

`target` is sent only by permissions that name a record.

The answer is `{ ok: true, result }` or `{ ok: false, error }`.

### Queued Calls

The floor sends calls straight away while the internet is up.

Offline, a call marked `queueable` goes into the floor outbox as kind `api`. It is sent later in seq order, with the same body and a fresh signature.

If the user's session ended meanwhile, the cloud still takes a queueable call. The claimed user must exist and match. The audit row says `actorVerified: false`.

A permission that is not queueable refuses an ended session: Session Expired. Offline it answers Needs The Internet.

### The Rate Limit

Counted per device and permission, in one minute windows, in `floor_api_rate`.

Over the limit answers 429 with Retry-After.

If the counter store is down the call goes ahead, as the other BIMS limiters do. The write itself still needs the database, so this opens nothing new.

### Adding A Permission

Each group has its own file in `src/lib/server/floor-api/permissions/`: `runs`, `motion`, `opentron`, `logs`, `sessions`, `settings`, `records`.

Edit only your group's file. `index.ts` and the registry never change.

`logs.ts` holds the worked example, `logs.appendAudit`.

```ts
export const myWrite = definePermission({
	name: 'runs.markDone',          // <group>.<camelCase>
	group: 'runs',
	queueable: false,
	rateLimit: { perMin: 30 },
	target: 'required',             // or 'none'
	operators: [],                  // extra update operators, e.g. ['$unset']
	schema: z.strictObject({ note: z.string().max(200) }),
	handler: async (ctx) => ctx.helpers.updateById(StepProgramRun, ctx.target!.id, { note: ctx.data.note })
});
export const runs: FloorPermission[] = [myWrite];
```

The handler gets `ctx`: `device`, `actor`, `target`, `data`, `requestId`, `permission`, `now`, `helpers`.

The helpers are the only way to write:

| Helper | Does |
| --- | --- |
| `findById(model, id, fields?)` | Reads one record |
| `insertOne(model, doc)` | Adds one record; `_id` is required, a second call inserts nothing |
| `updateById(model, id, update)` | Plain fields or `$set` `$push` `$addToSet` `$inc`; history kept |
| `archiveById(model, id)` | Sets `archivedAt` and `archivedBy`; the model needs both fields |
| `audit(action, details)` | One more AuditLog row as the acting user |

Throw `new FloorApiError(status, 'Short Message')` to refuse.

Take insert ids from the request, such as `` `floor-api:${ctx.requestId}` ``, so a retry inserts once.

A unit test fails any permission file that deletes, writes many records, writes a model directly or touches a collection natively.

Call it from the floor with `floorApi(name, { target, data }, { actor, queue })` from `src/lib/server/floor/api-client.ts`. The actor is the logged-in user and `sessionIdOf(cookie token)`.

### Registering The Mac

1. On the Mac: `npx tsx --tsconfig tsconfig.json scripts/floor-device-key.ts --device imac`. It writes `~/bims-floor/floor-device.key` (0600) and prints the public key.
2. From a machine with an Atlas write login: `scripts/floor-device-key.ts --register --device imac --public <key> --name "Lab iMac" --permissions <names>`. It reports.
3. Run it again with `--apply`. One `floor_devices` row and one AuditLog row are written.
4. Change the list later with `--permissions a,b --device imac --apply`. `*` allows every permission.

No Vercel setting is needed. The private key never leaves the Mac.

`FLOOR_DEVICE_KEY_FILE` moves the key file.

### Revoking

`scripts/floor-device-key.ts --disable --device imac --apply`. Every call from it is refused from the next request.

`--enable` turns it back on. A new key: make a new file, then `--register` again.

### New Collections

| Collection | Holds | Index |
| --- | --- | --- |
| `floor_devices` | Devices, public keys, permissions | `_id` only |
| `floor_api_nonces` | Nonces taken | `{ expiresAt: 1 }`, TTL 0 |
| `floor_api_requests` | Results by `requestId`, 14 days | `{ expiresAt: 1 }`, TTL 0 |
| `floor_api_history` | Prior values of changed fields | `{ collection: 1, docId: 1, at: -1 }`, `{ requestId: 1 }` |
| `floor_api_rate` | Rate counters | `{ expiresAt: 1 }`, TTL 0 |

Declared, not created. Run `scripts/ensure-indexes.ts`, then `--apply`. Until then old rows are swept now and then.

### Floor Write API Risks

A queued call taken after its session ended trusts the device for who made it. It is marked unverified.

A stolen key file can make any call in the device's list until it is disabled. Keep the list short.

The schemas check `data`. Nested objects must be strict too; the lint cannot see that.

`floor_api_history` grows without limit. It is small per write.

## Floor Write API Wave 2: Runs, Logs, Sessions (2026-12-11)

On the floor, the Run page and the log writers now write through the Floor Write API. Off the floor nothing changed.

### Runs

| Permission | Does | Queued | Per Minute |
| --- | --- | --- | --- |
| `runs.startRun` | Start from Setup: the program, the wax or reagent run, the step run and the arm lease | No | 10 |
| `runs.controlRun` | Pause, Resume, Stop or Grab Tip From on one run | No | 60 |
| `runs.recoverRun` | Recover on one robot: its active step runs, or its open wax and reagent runs (the force reset) | No | 20 |
| `runs.finishRun` | One run's end: a stale queued run failed, or a finished run closed | No | 30 |
| `runs.nextTip` | Next Tip by hand on one robot | No | 30 |

Each one runs the cloud's own step-program code. The code takes a writer: the cloud's writes as before, or the helpers inside the API's transaction.

The cloud checks the acting user's BIMS permissions again, as the page does.

A reagent Start through the API opens no fill lot. Today's must be picked in Setup: Pick Today's Fill Lot In Setup.

A run whose end must sort carts is not closed by `runs.finishRun`. The cloud closes it with its own cart code on the runner's next heartbeat or event, or on the cloud Run page.

On the floor, page loads and polls never end or close a run. The cloud does it, and the floor's Start ends a stale queued run with `runs.finishRun` first.

There is no runner permission. The runner's calls are relayed to the cloud, or answered locally and synced (Phase 3).

Phase 3's floor-held runs still come first. The API covers what the floor declines.

### Logs

| Permission | Collection | Per Minute |
| --- | --- | --- |
| `logs.appendMove` | `robot_arm_moves`, up to 200 new rows per call, insert only | 120 |
| `logs.appendChange` | `robot_arm_changes` | 120 |
| `logs.appendDeviceEvent` | `device_events` | 60 |
| `logs.appendChuteScan` | `robot_arm_chute_scans` | 120 |
| `logs.closeChuteWarning` | one chute scan, by id | 600 |
| `logs.appendOt2Sync` | `ot2_move_syncs`, one OT-2 run by id | 120 |
| `logs.appendLinkSamples` | `robot_link_samples`, up to 200 new rows per call, insert only | 60 |

All are queued offline. Every new row carries its own id, so a resend adds nothing.

`src/lib/server/floor/log-writer.ts` sends them. A log row needs a logged-in user behind it. A Pi's own call or a background job still writes Atlas, and the write guard lists it.

### Sessions

No permission. Login, the session check and logout already go to the cloud's own routes. Adding the device signature to them is next.

### Schema Fields Added

`wax_filling_runs.armWaxFill.stepProgramRunId` and `experimental`, and `reagent_batch_records.armReagentFill.stepProgramRunId` and `experimental`. They were written with strict off before.

### Still Writing Atlas On The Floor

The Batch Note save on a running reagent run.

Log rows with no user behind them.

Every page outside the Robot Arm Run page.

## What It Saves

Using B's numbers.

| Traffic | Today | After | Phase |
| --- | --- | --- | --- |
| Step runner idle polls | About 540 requests/h to Vercel, about 7,400 Atlas operations/h | 0 to Vercel; the floor forwards a summary each minute | 2 |
| Step runner during a run | About 4,000 to 9,000 requests/h; about 12,000 Atlas operations/h for control | LAN only; the outbox sends a batch every few seconds | 2 |
| Check Cart | 1 blocking trip per cart, 0.4 s median, up to 30 to 50 s spikes | LAN, a few ms; or no trip with Phase 0 | 0 / 2 |
| Step panel live view | 3,600 requests/h per open tab | LAN only | 3 |
| Bridge trigger poll | 12,000 to 21,600 requests/h for three bridges | LAN only, or 5 s with no new machine | 0 / 5 |
| Bridge command long-poll | About 43,000 Atlas operations/h for three | LAN only | 5 |
| Heartbeats and link samples | About 1,500 requests/h; 323 rows/h written | LAN; hourly rollups go up | 5 |
| Protocol-mode loop | 6,000 to 13,000 requests/h; about 10 blocking per cart | LAN only | 6 |
| Vercel functions held by long-polls | About 4, all day | 0 after Phase 5 | 5 |

After Phase 5 the floor's idle load on Vercel drops from about 14,000 to 24,000 requests an hour to about 60 heartbeats and a few outbox batches.

Atlas loses about 65,000 to 75,000 operations an hour, roughly half of its idle load.

What goes up to Atlas is small: about 1,000 to 2,000 rows a day from B's tables, plus step run events.

## Risks

| Risk | What Happens | Answer |
| --- | --- | --- |
| Two copies disagree | A cart edited in the office and on the floor at once | One owner per record; the cloud refuses edits to leased records |
| Floor server dies mid-run | The runner cannot upload or check carts | The runner journals and takes its offline rule; Reclaim, then point back at Vercel |
| Outbox entry parked | A change never reaches the cloud | Alert; the parked entry is kept with its reason for review |
| A slow link takes ownership away | Two writers | No time-based expiry; only an explicit release or Reclaim |
| Version skew | The cloud cannot read a new entry | `schemaVersion`; deploy the cloud first; parked, never dropped |
| Office cannot see the floor while offline | Reports lag | Status card shows the last sync time; catch-up is in order |
| Another machine to look after | Updates, disk, power | Auto-deploy from GitHub, monitoring, UPS, nightly backup |
| Floor login | Users cannot log in while offline | Decision below: mirror users, or cached sessions |
| Scope creep into Protocol mode | Protocol mode changes before it is approved | Phases 0 to 4 touch only step mode; 5 and 6 each need their own approval |
| Mirror misses a change | The floor decides on old data | Hourly full compare; the cloud re-checks every Check Cart decision |
| Change streams need a live Atlas connection | Mirror stops when the internet drops | Resume token; it catches up on reconnect, or a full compare if the token expired |

## New Code, When Approved

| Piece | Where | Touches Protocol Mode |
| --- | --- | --- |
| `BIMS_TARGET=floor` adapter switch | `svelte.config.js`, `package.json` (`@sveltejs/adapter-node`) | No; Vercel builds are unchanged |
| Floor route allowlist | `src/hooks.server.ts` | No; only active with `BIMS_ROLE=floor` |
| Outbox, mirror, leases | `src/lib/server/floor/` | No |
| Cloud sync and lease routes | `src/routes/api/agent/floor/` | No |
| Models | `floor_leases`, `floor_sync_state` in the cloud; `floor_outbox` on the floor | No |
| "Held By The Floor" guards | Cart and step run actions, from Phase 4 | Only in step-mode paths until Phase 6 |
| Floor build job | `.github/workflows/floor-build.yml` | No |
| Floor Server card | Robots board | No |

## Decisions Needed

For Alejandro and Jacob.

1. Did Jacob already spec a local server? His notes may change this design.
2. Hardware: a new x86-64 mini PC (recommended), or a Pi 5 with 8 GB and NVMe?
3. Approve buying the mini PC, a small UPS and a USB backup disk.
4. Where it sits on the floor, and who has physical access.
5. The mirror reads Atlas with a read-only user on the box, or pulls through a cloud API so no Atlas credential is on the floor.
6. Floor login while offline: mirror user password hashes to the floor, or require the cloud and accept no new logins while offline.
7. Approve Phase 0: Workstream A (Pre-fetched Check Cart) and long-polls on change streams.
8. Approve Phase 0's trigger-poll change. It changes the protocol-mode bridges, so it needs its own approval.
9. Approve Phase 1: set up the box with the mirror only, nothing pointing at it.
10. Approve the GitHub Actions floor build, the only new build path.
11. Is a new step run starting while the internet is down needed (Phase 3), or is finishing the runs already started enough (Phase 2)?
12. How long the floor may own a bucket pass (Phase 4), and whether the office may Reclaim it during a run.
13. Whether Phases 5 and 6 (Protocol mode and the bridges) are wanted at all, or the floor server stays step-mode only.

### Floor Write API Wave 3: Foundation

The framework changes the area permissions build on. Everything stays backward compatible: a permission written before wave 3 compiles and behaves as before.

- **`audit: false`** (per permission, default on): no per-call AuditLog row; signature, nonce, rate limit, idempotency and the stored result are unchanged. Set only on `motion.floorHeartbeat` (about 2,900 rows a day); its `floor_liveness` row is the record.
- **`maxBodyBytes`** (per permission): default 64 KB, hard cap 1 MB, checked at definition and in the handler, which stops reading a body past the limit (413).
- **`restoreById`** reverses `archiveById`: `floor_api_history` op `restore`, 409 Record Not Archived for a live record, and the record's R2 trash rows stamped `restoredAt`/`restoredBy` (another record's row or a purged one is refused first). `restoredAt`, `restoredBy` and `purgedAt` (already on `robot_arm_archive_entries`) are now reserved: no other helper or schema writes them, so the floor never purges.
- **Restore permissions** (`recordPermissions` `restore` variant): `settings.restorePose`, `settings.restoreMoveSet`, `settings.restoreSequence` (close the trash rows) and `settings.restorePoseCalibration` (puts back the R2 copy's status). Teach Restore on the floor now restores in place through them (`restoreFromR2`, and the legacy in-place restores in `robot-arm-animation.ts`). An item archived off the floor lives only in R2 and is restored from the cloud BIMS. Delete For Good stays refused on the floor; purge is the cloud cron only.
- **Restart 500s fixed**: `floor/runtime-ref.ts` imports `runtime.ts` once per process for every caller (sessions, api-client, liveness, login-relay, page-gate, route-gate, write-guard, robot-arm-motion, hooks.server.ts), and never with the floor off. `StepProgramError` moved to `step-program/errors.ts` (re-exported from `service.ts`), so `http.ts` no longer loads `service.ts`.
- **Scan test** (`floor-api/floor-switch-scan.test.ts`): a file in the wave 3 areas with a Mongoose write and no floor switch fails unless allowed with a reason. Seeded with 35 "wave 3 pending" files, pruned after the area merges.
- Left: the new permissions must be added to the floor device's list in `floor_devices` if it is not `['*']`.

### Floor Write API Wave 3: Opentron Maintenance And Labware

On the floor the Opentron pages and `/api/opentrons-lab` routes write through the Floor Write API. Off the floor nothing changed.

| Permission | Does | Queued | Per Minute |
| --- | --- | --- | --- |
| `opentron.saveLabware` | Upload one labware definition, by id, audited | No | 30 |
| `opentron.registerRobot` | Add a robot | No | 10 |
| `opentron.updateRobot` | Robot fields, Deactivate, its line (stamped and audited when it changes) | No | 30 |
| `opentron.robotProtocol` | A robot's protocol entry after an upload or a run-start re-sync | No | 30 |
| `opentron.createProtocol` | A stored protocol .py | No | 20 |
| `opentron.updateProtocol` | Its metadata, or Delete (isActive false) | No | 60 |
| `opentron.recordDeployment` | A deploy's requirements, deployment entry and audit row | No | 30 |
| `opentron.restartServer` | The restart_robot_server job and its audit row | No | 6 |
| `opentron.runRecordStatus` | A run record's status after Play, Pause or Stop | Yes | 60 |
| `opentron.appendDirectCalls` | The browser's tailnet call trace, up to 50 new rows | Yes | 120 |

They live in `permissions/opentron-lab.ts`, added to the opentron group in `index.ts`.

The Labware Position Check save uses `settings.createLabwareOffset` and `settings.updateLabwareOffset`. Audit-only rows (bridge token, relay, mx.command verb, tailnet restart, re-sync, LPC) go through `auditRow`: `logs.appendAudit` on the floor.

Not written on the floor: the health badge's and Info's version and health stamps (GET polls; nothing reads them back). The floor always calls a robot directly, so it writes no queue rows.

Left as it is:

- Labware Delete: refused on the floor (Labware Delete Is Office Only). Labware has no archive fields, and an archived copy would still be bundled.
- `run-lifecycle-records.ts`: the protocol-mode Run Wizard (wax, reagent, diluent). Its cart, fill lot and equipment writes are many records per action. It needs its own design and approval.
- `run-lifecycle.ts` createAndStartRun and pollRunStatus: nothing calls them.
- A body over 64 KB is refused: a large labware definition, protocol .py or analysis cannot be saved from the floor until a permission can raise its limit.

### Floor Write API Wave 3: Calibration And Scanner

On the floor, the Deck Calibration Studio, the scanner position sets and the scanner routes write only through the Floor Write API. Off the floor nothing changed.

New permissions, in `permissions/calibration.ts` (appended to their groups in `permissions/index.ts`):

| Permission | Does | Per Minute |
| --- | --- | --- |
| `settings.applyDeckEdits` | Apply / Align on one labware definition: new hole positions computed from the stored ones, one `deck_calibration_edits` row per hole | 60 |
| `settings.publishDeckVersion` | Freeze the stored definition as the next `deck_versions` row | 30 |
| `settings.rollbackDeckVersion` | Copy an old version forward as a new one | 10 |
| `settings.recordDeckSync` | Sync: the robot's protocol entry and each version's `publishedToRobots` | 30 |
| `settings.resolveWellIssues` | Mark or reopen a reagent run's well-tracker entries | 60 |
| `settings.setDefaultScannerPositionSet` | The default set, clearing the robot's other defaults in the same call | 30 |
| `settings.archiveScannerPositionSet` | Delete of a set: archived, title freed, never removed | 30 |
| `opentron.tipCalibrationJob` | A `calibrate_tip` bridge job, with the stored tip rack definition, or its expiry | 20 |
| `opentron.sweepControl` | Pause, Resume, Cancel, Abandon, the stranded close, a log line, and the expiry of the sweep's jobs | 120 |

None is queueable. Tip calibrator saves and set edits use the wave 2 `settings.*TipCalibratorFixture` and `settings.*ScannerPositionSet`. Audit rows go as `logs.appendAudit`.

Scanner position sets have `archivedAt` and `archivedBy`. Lists, the set page and sweeps skip archived sets.

Left as is:

- A finalized reagent run's well-tracker stamp is refused on the floor (Run Finalized). The page uses the `allowFinalized` opt-in, which the helpers do not have.
- Robot uploads, maintenance runs and the daemon's sweep progress (`src/lib/server/opentrons/**`, `api/agent/ot2/**`) belong to other areas.
- Decks And Trays (Equipment) is not robot calibration.

### Floor Write API Wave 3: Robot Arm

Most of the Robot Arm pages already wrote through the API after Wave 2. Wave 3 closes what was left.

| Permission | Does | Queued | Per Minute |
| --- | --- | --- | --- |
| `runs.openFillLot` | Setup's reagent lot pick: joins today's fill lot, or opens it with one insert whose id comes from the request | No | 20 |
| `runs.applyBatchNote` | Save Note during an arm reagent run: the run's reagent_prep note replaced, the note added to each cart the runner reported filled | No | 30 |

Both are in `permissions/arm-runs.ts`, group `runs`, and check the acting user's `manufacturing:write` again.

Cart records stay add-only. A re-saved note can leave the earlier one on a cart until the run ends; the cloud's end write then puts the run's note on every cart.

The Control tab's connection log row is a page-load write. The floor skips it; the cloud's Control tab still writes it.

Left as they are:

- The arm Pi's own POSTs (tunnel, webhook, ot2-commands) and the iMac link monitor go to Vercel, not the floor. `logs.appendLinkSamples` has no floor caller: its only callers carry an agent key and no user session.
- The Movement Log sync and the thermal poll already write through `logs.*` as the user.
- Restore and Delete For Good from the R2 trash, and the daily purge, stay off the floor.

Larger bodies needed: `records.createCleanup` (the raw frames of a recording, about 70 KB a minute at 30 Hz), `records.updateCleanup`, `settings.createPoseCalibration` and `settings.createTagCalibration` (a 480 px JPEG thumbnail).
