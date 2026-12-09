# LOCAL-FIRST-1 — Keep The Floor Local

Scope written 2026-12-04. Owner: Alejandro. Input: Jacob's idea of a local computer and database that syncs to the cloud.

## Goal

Every machine on the floor should make as few trips to Vercel and MongoDB Atlas as possible.

A run should never stop because the internet is slow or down.

The cloud stays the system of record for the office, reports and the customer apps.

## Where We Are Today

### The Step Program Runner Is Already Local

The OT-2's own Pi downloads the whole program once, at the start.

The OT-2 and the arm talk over the USB cable, with no server in between.

Every event is written to a journal on the Pi first and uploaded later, so a BIMS outage never stops a run.

Pause, Resume and Stop arrive by a light poll every 2 s or more.

### One Blocking Trip Is Left

Check Cart asks BIMS, for every cart, whether to fill it or skip it.

That trip goes OT-2 Pi → Vercel → Atlas → back, about 0.4 s median in the run data.

When it fails, the program's offline rule (skip or hold) decides.

### The Rest Of The Floor Still Talks To The Cloud

Measured writes to Atlas in the 7 days before 2026-12-04:

| Collection | Writes / 7 Days | Source |
| --- | --- | --- |
| robot_link_samples | 54,204 | OT-2 bridge connectivity samples |
| ot2_bridge_commands | 2,029 | Commands BIMS queues for the OT-2 bridges |
| robot_arm_moves | 1,033 | Arm Movement Log |
| device_chunks / device_events | 2,055 | SPU device uploads |
| webhook_logs | 965 | Particle webhooks |
| cv_images | 887 | CV station photos |

Reads and polls are not logged anywhere, and nobody can open the Vercel logs. Workstream B counts them from the code.

## Can The OT-2 Pi Do It?

### Yes, For Its Own Run

| Resource | B07 | Step Runner Needs |
| --- | --- | --- |
| Free Disk On /data | 10.6 GB of 13.7 GB | About 45 KB of journal per cart plus 80 KB per run; a 24-cart run is about 1.2 MB |
| Memory | Small (Raspberry Pi, size confirmed in Workstream B) | 37 MB |
| CPU | Shared with the Opentrons robot server | Under 1% |

Measured 2026-12-04: a 1-cart run journals 127 KB (409 events), 3 carts 220 KB (764 events). A program is 130 to 260 KB.

Journals of finished, uploaded runs are deleted after 14 days, so disk use stays flat.

Even with no pruning, 10 GB holds thousands of runs.

### No, For A Floor Database

The OT-2's root file system is read-only and an OT-2 software update replaces it.

Its memory is shared with the Opentrons robot server, which must never be starved mid-run.

MongoDB needs a 64-bit system with far more memory than the OT-2 Pi has free.

A database that the arm, the scanners, the cameras and both OT-2s all depend on should not live inside one robot.

So the floor database belongs on its own small computer, not on an OT-2.

## Workstreams

### A — Decide Carts On The Pi (Build Now, Experimental Mode Only)

The runner downloads the cart list with the program and decides fill or skip on the Pi.

BIMS checks every decision when the events arrive and flags any it would have made differently.

This removes the last blocking trip from a step run.

It is a per-program option, Cart Check: Live or Pre-fetched. Live stays the default.

Trade-off: a cart changed in BIMS after the program starts is not seen until the run's events upload.

Protocol mode is untouched.

### B — Measure The Floor's Traffic (Now, Read-Only)

List every floor machine that talks to BIMS: the OT-2 bridges, the step runner, the arm Pi, the CV stations, the scanner bridges and the browser pages on the floor.

For each one, record each endpoint it calls, how often and whether a run waits on it.

Add up requests per hour, and how many of them block a run.

Confirm the OT-2 Pi's memory and CPU on B07 with read-only commands.

### C — Design The Local Floor Server (Design Now, Build Only With Approval)

One small computer in the building runs BIMS's floor endpoints and a local MongoDB.

Floor machines talk to it over the LAN, not to Vercel.

It syncs with Atlas in the background using the same journal the step runner uses: numbered events, saved locally, uploaded in order and applied once.

Each record has one owner at a time, so the two copies never fight. For example, a run and its carts belong to the floor while the run is active and to the cloud otherwise.

The design answers: what hardware, which collections live locally, which direction each one syncs, what happens when the internet is down for an hour or a day, how the office sees live floor state, and how it is backed up.

Buying or installing a machine needs Alejandro's approval.

## Rules

Protocol mode stays exactly as it is.

No run of any mode is started by this work; Alejandro presses the buttons.

No OT-2 software update, ever.

Nothing is installed on any robot or Pi without approval.

## Open Questions

Did Jacob already spec the local server? His branch was not found on GitHub, so his notes may change Workstream C.

Is a cart change made in BIMS during a run rare enough for Pre-fetched mode to be the default later?

Which machine would host the floor server: a new mini PC, or the workstation that already runs BIMS locally at localhost:5176?
