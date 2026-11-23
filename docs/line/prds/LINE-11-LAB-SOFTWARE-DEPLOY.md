# LINE-11 — Versioned, reproducible deploys of lab software

**Status:** Draft, 2026-11-23
**Owner:** Jacob
**Build now?** Build scripts, manifests, units, BIMS version checks: yes. Rollout to each device: needs hardware (and each device's
maintenance window).
**Depends on:** LINE-02 (device identity — the version is reported under a device's identity), LINE-03 (heartbeat/event ingest where
versions are checked). Feeds LINE-12 (hazard H7 "wrong software version", change control §8, IQ).

---

## 1. Summary

Lab software today is deployed four different ways and none of them can say exactly which commit is running:

- **Arm Pi**: a separate checkout on the Pi, patched in place by ~20 regex installers (`services/robot-arm/scripts/install_*_router.py`)
  that edit `app.py`; service version is a hand-edited constant `SERVICE_VERSION = "0.2.0"`.
- **OT-2 bridge daemon**: copied file-by-file with `scp` to `/data/ot2-bridge/` (`scripts/OT2-BRIDGE-DEPLOYMENT.md`), version is a
  hand-edited string `VERSION = "ot2-bridge/1.7.0"`.
- **Capture agent**: sparse git checkout of a long-lived branch on each station, `__version__ = "0.1.0"` forever.
- **Station firmware** (new, LINE-08) and **line controller** (new, LINE-04): not deployed yet — this PRD sets their pattern before the
  first install.

LINE-11 defines one release artifact per component, built by a script from a **tagged commit of this repo**; a version string
`<component> <semver>+<git short sha>` generated at build time and reported in every heartbeat and every event (`swVersion`);
install and rollback procedures with A/B directories; systemd units under version control; pinned dependencies; config separated from
code; a deploy log in `progress.txt`; and BIMS-side checks that reject or quarantine events from versions it does not know.

## 2. Goals

- G1. For any event in BIMS, you can name the exact commit of every lab component that produced it.
- G2. Any device can be rebuilt from the repo + its env file to a byte-identical install (modulo env).
- G3. Rollback to the previous version on any device in < 5 minutes with one command, no network needed.
- G4. BIMS knows which versions are allowed for production, and never silently applies events from an unknown or blocked version.
- G5. No secrets in git; env files are documented by `*.env.example` templates in git.
- G6. Every deploy (lab or cloud) is traceable per CLAUDE.md "Deployment Rules".

## 3. Non-goals

- Not changing the BIMS (Vercel) deploy pipeline — it is already traceable via the GitHub integration (CLAUDE.md). This PRD only adds
  the BIMS side of version checks.
- Not a fleet manager (no Ansible/Mender/balena in v1). A small script over SSH is enough for ~6 devices; revisit if the fleet grows.
- Not updating the Opentrons robot software itself (it is vendor software; we record its version, LINE-06).
- Not OTA firmware for the Pico in v1 (USB flash with a script; see §5.6).

## 4. Background (citations)

- Arm Pi installers: `services/robot-arm/scripts/install_move_router.py:1-30` ("Copy move.py next to app.py first, then run …
  Two idempotent edits to src/server/app.py"; `sudo systemctl restart robot-arm`); same pattern for gpio
  (`install_gpio_router.py:1-24`), thermal, hold, depth, apriltag, barcode, conveyor, ot2_link, recordings, servo_config, fires,
  bus_lock, change_reporter, vision_quality, replay_settle (`services/robot-arm/scripts/`). Installers report themselves to BIMS's
  Change Log with an app.py hash (`services/robot-arm/CHANGE_REPORTING.md:7-14`). NEXT_STEPS notes fixes "never made it to this branch"
  (`services/robot-arm/NEXT_STEPS.md:94`).
- Arm service version constant: `services/robot-arm/src/server/app.py:70` (`SERVICE_VERSION = "0.2.0"`), reported at `:524`.
  Dependencies unpinned: `services/robot-arm/requirements.txt` (`fastapi>=0.110`, `uvicorn[standard]>=0.27`, `httpx>=0.27` …);
  gpio.py says deps live "inside the uv project" on the Pi (`gpio.py:40`) — i.e. the Pi has a `uv` project that is not in this repo
  (inference).
- OT-2 daemon: `scripts/OT2-BRIDGE-DEPLOYMENT.md:44,61-69` (scp of `ot2-bridge.py`, `run.sh`, `.service`), `:80` pip `--user`
  quirk, `:94-120` `.env`, `:137-148` systemd, `:162-170` rollback "restart the old daemon manually". Version string
  `scripts/ot2-bridge.py:117`; heartbeat `metadata.version` (`OT2-BRIDGE-DEPLOYMENT.md:156`). Unit file `scripts/ot2-bridge.service`
  (root FS read-only, remount to install).
- Capture agent: sparse checkout of branch `bims-capture-agent` (`services/bims-capture-agent/provision-station.sh:69-75`,
  `RUNBOOK.md:131-135`), `__version__ = "0.1.0"` (`agent.py:31`), unit reads `EnvironmentFile=/etc/bims/station.env`
  (`bims-capture-agent.service:12-14`), unpinned `requirements.txt`.
- Other lab units in git: `services/robot-arm/scripts/arm-tunnel/arm-tunnel.service`, `funnel-watchdog/*.service|.timer`,
  `scripts/ot2-tailscale.service`.
- Charter: `swVersion: "lc 0.1.0+<git sha>"` in the event envelope (README §3.1); Phase-0 item "arm Pi code deployed from versioned
  builds" (README §4); CLAUDE.md: "Every deployment must be traceable to a GitHub commit … log it immediately in progress.txt".
- Review facts: 6 of 63 loop failures were "protocol deploy errors" (README §6) — OT-2 protocol bundles are versioned by BIMS
  already (LINE-06 owns protocol bundles; this PRD only covers daemon/service code).

## 5. Design

### 5.1 Components and artifacts

| Component id | Source in repo | Runs on | Artifact | Install root |
|---|---|---|---|---|
| `lc` | `line-controller/` | LC host (arm Pi or small Linux box) | `lc-<ver>.tar.gz` (wheel + locked deps wheelhouse + units + manifest) | `/opt/bims/lc/releases/<ver>/` |
| `arm` | `services/robot-arm/` (**full service source**, see §5.3) | arm Pi | `arm-<ver>.tar.gz` | `/opt/bims/arm/releases/<ver>/` |
| `ot2d` | `scripts/ot2-bridge.py` + `ot2-bridge-run.sh` (moved to `services/ot2-daemon/` in a later step, optional) | each OT-2 (Pi inside) | `ot2d-<ver>.tar.gz` (pure Python + vendored wheels matching OT-2 Python) | `/data/bims/ot2d/releases/<ver>/` (OT-2 root FS is read-only) |
| `capture` | `services/bims-capture-agent/` | camera stations | `capture-<ver>.tar.gz` | `/opt/bims/capture/releases/<ver>/` |
| `pico` | `firmware/station-pico/` | station Picos | `pico-<ver>.uf2` (C) or `pico-<ver>.zip` of `.mpy` + `version.json` (MicroPython) — LINE-08 decides | flashed |

All artifacts are built by `line-controller/release/build.py <component> --tag <tag>` (new) from a **clean checkout of a tag**
`lab/<component>/v<semver>` (e.g. `lab/arm/v0.3.0`). The build refuses if the working tree is dirty, the tag is not on a commit
reachable from `origin/master` (or `feat/line-controller` until merge), or lockfiles are out of date.

### 5.2 Version string and manifest

- **Format:** `<component> <semver>+<sha7>` e.g. `arm 0.3.0+4f82b1e`. Dirty or untagged dev builds: `arm 0.3.0-dev.<n>+<sha7>.dirty`
  — BIMS treats `-dev`/`.dirty` as **non-production** (§5.8).
- Generated at build into `<component>/_version.py` (Python) or `version.json` (firmware) — never hand-edited. Existing constants
  (`SERVICE_VERSION`, `VERSION`, `__version__`) are replaced by an import from the generated file with a fallback
  `"<component> 0.0.0+unknown"` when run from a raw checkout.
- **Manifest** `MANIFEST.json` in every artifact:
  ```jsonc
  { "component": "arm", "version": "0.3.0", "sha": "4f82b1ec…", "tag": "lab/arm/v0.3.0", "builtAt": "…", "builtBy": "<git user>",
    "python": "3.11.2", "platform": "linux-aarch64", "lockfileSha256": "…",
    "files": { "<relpath>": "<sha256>", … },           // every installed file
    "units": ["robot-arm.service"], "envExample": "arm.env.example",
    "minBims": "line-api-v1", "notes": "release notes path" }
  ```
- Artifact sha256 published alongside (`<artifact>.sha256`) and recorded in BIMS (§5.8).

### 5.3 Arm Pi: retire in-place patching

The arm Pi's live `app.py` is a hand-merged file. Steps (one-time, needs the Pi):

1. **Capture**: copy the Pi's live service tree (read-only `tar` over SSH, no restart) into the scratch area; diff against
   `services/robot-arm/src/`; commit any live-only code into the repo on a branch (it is the truth today). The installers' edits become
   ordinary source: `app.py` includes every router directly.
2. **Freeze installers**: `install_*_router.py` remain in the repo for history but print "superseded by lab release; see LINE-11" and
   exit non-zero unless `--legacy`.
3. **Lock deps**: `services/robot-arm/pyproject.toml` + `uv.lock` (uv is already used on the Pi — gpio.py:40). `requirements.txt`
   regenerated from the lock for reference. Pinned `feetech-servo-sdk==1.0.0` kept.
4. **Units in git**: `services/robot-arm/deploy/robot-arm.service` (ExecStart from `/opt/bims/arm/current/...`,
   `EnvironmentFile=/etc/bims/arm.env`, `Restart=on-failure`, `User=` non-root as today — inference, confirm HA-P14).
5. Change Log reporting (`bims_changes.py`) keeps working; `service_started` now reports the full version string.

### 5.4 Install layout and procedure (all Linux components)

```
/opt/bims/<component>/
  releases/<version>/          # unpacked artifact, read-only after install (chmod -R a-w)
    MANIFEST.json  venv/  app/  units/
  current -> releases/<version>   # symlink, switched atomically
  previous -> releases/<version>  # symlink to the last good one
/etc/bims/<component>.env      # config + secrets, root:bims 0640, never in git
/var/lib/bims/<component>/     # state (LC SQLite event log lives here — never inside releases/)
```

**Alignment with LINE-04 (read after drafting):** LINE-04 §5 already specifies `/opt/line-controller/venv`,
`/etc/line-controller/secrets.env` + `line-controller.toml`, and `requirements.lock`. For the `lc` component this PRD keeps LINE-04's
roots and only adds the release structure inside them: `/opt/line-controller/releases/<ver>/venv`, `/opt/line-controller/current`
(the unit's `ExecStart` points at `current/venv/bin/python`), config stays in `/etc/line-controller/`, the SQLite log stays wherever
LINE-04 puts it (outside `releases/`). A pinned, hash-checked `requirements.lock` (pip-tools `--generate-hashes`) satisfies the
lockfile rule as well as `uv.lock`; each component picks one. See C16.

`line-controller/release/install.sh <artifact> [--dry-run]` (copied with the artifact; runs on the device):
1. Verify sha256; verify the manifest's `platform`/`python` match the device.
2. Unpack to `releases/<version>/`; create the venv **offline** from the bundled wheelhouse (`uv pip install --offline` or
   `pip install --no-index --find-links`); verify every file hash in the manifest.
3. Pre-flight: `app --self-test` (imports, config schema check against `/etc/bims/<component>.env`, prints version). Abort on failure
   (current untouched).
4. **Safe-to-restart check** per component: arm — `GET /sessions/active == {"active": null}` (as today, `install_move_router.py:22`)
   and no LC job running; LC — not `running/pausing/paused/stopping` (LINE-09 states) and unsynced events = 0 or operator confirms;
   ot2d — no protocol run active; capture — no capture in progress.
5. Install units: copy `units/*.service` to `/etc/systemd/system/` only if changed (hash compare), `daemon-reload`.
6. `previous -> current target`, `current -> new`, `systemctl restart <unit>`.
7. Post-check within 60 s: health endpoint returns the new version; heartbeat reaches BIMS (when online) with the new version.
   On failure → automatic rollback (§5.5).
8. Write `/var/lib/bims/<component>/deploy-log.jsonl` line `{at, from, to, by, result}` and print the progress.txt block (§5.7).

OT-2 variant (`install-ot2.sh`): `mount -o remount,rw /` only for the unit copy, then `remount,ro`; artifact under `/data/bims/ot2d/`;
Python deps bundled as pure-Python wheels into the release dir and put on `PYTHONPATH` by `run.sh` instead of `pip --user`
(removes the `--user` quirk, `OT2-BRIDGE-DEPLOYMENT.md:80`). Requires HA-P15.

### 5.5 Rollback

- `line-controller/release/rollback.sh <component>`: swap `current` ↔ `previous`, restart, run the post-check. No network required.
- Automatic on failed post-check in install step 7.
- Releases kept: last 5 per component (prune older, never `current`/`previous`).
- Rollback is a deploy: it is logged the same way (§5.7) and reported in the next heartbeat.
- Pico: re-flash the previous `.uf2`/bundle kept at `/opt/bims/pico/releases/<ver>/` on the LC host.

### 5.6 Station firmware (Pico)

- Build reproducibly in a pinned container or pinned SDK version (C: pico-sdk tag; MicroPython: pinned firmware `.uf2` + `mpy-cross`
  version) — LINE-08 picks language; this PRD requires the pin.
- `version.json` embedded; the Pico reports `fw: "pico 0.1.0+<sha7>"` and its board unique id on connect (LINE-08 protocol) and the LC
  includes it in its heartbeat device list.
- Flash script `line-controller/release/flash-pico.sh` run from the LC host: puts the Pico in BOOTSEL via a GPIO/USB command if supported
  (HA-P16) or asks for the button; verifies the reported version after reboot.
- Safety-relevant firmware behaviour (hardware max on-time for solenoids, LINE-08) is a **revalidation trigger** (LINE-12 §8).

### 5.7 Config separation and the deploy log

- Each component ships `<component>.env.example` in git listing every variable, default and whether it is secret. Real env files live
  at `/etc/bims/<component>.env` only, created by hand or by a provisioning script that prompts; never committed; `.gitignore` already
  excludes `.env` (confirm pattern covers `*.env` under `services/`; edit listed in §6 if not).
- Secrets rotate without a release (env change + restart); an env change is logged as a deploy with `to: same version, config: changed`
  (hash of the env file's *keys and non-secret values* only).
- **Deploy log**: every lab deploy appends to `progress.txt` in the CLAUDE.md "Deployment Log Entries" format, adapted:
  ```
  Deployment: lab — <component> <version> on <deviceId>
  Source: tag lab/<component>/v<semver> @ commit <sha7> (artifact sha256 <first 12>)
  Retrieve this exact code: git checkout lab/<component>/v<semver>
  What this deployment is for: <one line>
  Rollback: line-controller/release/rollback.sh <component> (previous = <version>)
  ```
  `install.sh` prints this block; the operator (or agent) pastes it into the session's progress.txt entry. A deploy without a
  progress.txt entry violates CLAUDE.md.
- Additionally BIMS records each deploy it observes (first heartbeat with a new version) in `line_device_versions` (§5.8), so the log
  exists even if the progress.txt step was missed.

### 5.8 BIMS: known versions, reject or quarantine

New collection `lab_software_releases` (model `LabSoftwareRelease`, `src/lib/server/line/models/lab-software-release.ts`):
```ts
{ _id: string /* "arm 0.3.0+4f82b1e" */, component: 'lc'|'arm'|'ot2d'|'capture'|'pico', semver: string, sha: string,
  artifactSha256: string, tag: string, status: 'allowed' | 'shadow_only' | 'blocked', note: string,
  registeredAt: Date, registeredBy: {_id, username}, statusChangedAt: Date, statusChangedBy: {_id, username} }
```
Indexes: `{ component: 1, status: 1 }`.

New collection `line_device_versions` (latest per device + history), model in the same folder:
`{ _id: nanoid, deviceId, lineId, version, firstSeenAt, lastSeenAt }`, index `{ deviceId: 1, lastSeenAt: -1 }`.

- Registration: `line-controller/release/build.py --register` calls a BIMS script/API (`scripts/line/register-lab-release.ts`, run by a
  human with DB access, or a `line:admin` page action on `/line/releases`) — status starts `shadow_only`. Promotion to `allowed`
  requires `line:admin` and writes `AuditLog`; LINE-12 says when promotion needs a validation record.
- Checks in the Line API v1 ingest (implemented in LINE-03's applier, rule specified here):
  - Every event's `swVersion` and the heartbeat's per-device versions are looked up (cached per request).
  - `allowed` → normal.
  - `shadow_only` → events stored, **not applied** to production records; status page shows "shadow". (Shadow phase uses this.)
  - `blocked` → batch accepted for storage (never lose data) but every event becomes a `SyncConflict` of kind `blocked_version`; lease
    renew returns `{ ok: false, reason: 'blocked_version' }` and the LC refuses to start new jobs (LINE-04 reads the reason).
  - **unknown** version (not registered), `-dev` or `.dirty` → same as `shadow_only` plus an alert on `/line`; never applied in
    production. In non-production BIMS deployments (preview), unknown versions are applied (env `LINE_ALLOW_UNKNOWN_VERSIONS=true`,
    default false; refused at startup if set on production — detect via `VERCEL_ENV === 'production'`).
- Heartbeat body (lease renew) carries `devices: [{ deviceId, component, version, identity }]`; `/line` shows each with its status
  colour.
- Existing daemons outside the line (ot2-bridge heartbeat into `scanner_events` with `metadata.version`, OT2-BRIDGE-DEPLOYMENT.md:156;
  arm `service_started` change rows) are **not** gated by this in v1 — they keep working; their version strings just become precise.

### 5.9 Order of work

1. `line-controller/release/` build/install/rollback + `_version.py` generation; LC uses it from day one (LINE-04).
2. Capture agent and OT-2 daemon (smallest blast radius): artifact + install script; first install on one device each.
3. Arm Pi capture + freeze installers (§5.3) — needs a maintenance window, do it when the line is idle.
4. Pico with LINE-08.
5. BIMS release registry + ingest checks (with LINE-03).

## 6. Existing files touched

| File | Edit | Flag |
|---|---|---|
| `services/robot-arm/src/server/app.py` (:70, :524) | `SERVICE_VERSION` from generated `_version.py` with fallback; routers included directly (as part of §5.3 capture — this is the large one, a separate reviewed PR) | none (version string only changes format) |
| `services/robot-arm/scripts/install_*_router.py` (all ~20) | early exit "superseded" unless `--legacy` | none |
| `services/robot-arm/requirements.txt` | regenerated from `uv.lock` | none |
| `scripts/ot2-bridge.py` (:117) | `VERSION` from generated file with fallback `"ot2-bridge/1.7.0+unknown"`; keep the `ot2-bridge/` prefix for existing heartbeat consumers | none |
| `scripts/ot2-bridge-run.sh` | add release `PYTHONPATH`; resolve paths via `/data/bims/ot2d/current` when present, old path otherwise | none |
| `scripts/OT2-BRIDGE-DEPLOYMENT.md` | add "Release install (LINE-11)" section; mark scp steps legacy | docs |
| `services/bims-capture-agent/agent.py` (:31) | `__version__` from generated file | none |
| `services/bims-capture-agent/requirements.txt` | replace with lock-derived pins | none |
| `services/bims-capture-agent/RUNBOOK.md`, `provision-station.sh` | release install path instead of branch checkout (keep checkout as legacy) | docs/script |
| `.gitignore` | ensure `*.env` (not only `.env`) and `/line-controller/release/dist/` ignored — check first | none |
| `src/lib/server/permissions-registry.ts` | (shared with LINE-10's `line:admin`) | — |

## 7. New files

- `line-controller/release/build.py`, `install.sh`, `install-ot2.sh`, `rollback.sh`, `flash-pico.sh`, `README.md` (how to cut a release),
  `tests/test_build.py` (pytest: dirty tree refused, version format, manifest hashes, reproducibility — two builds of the same tag
  produce identical file hashes).
- For `lc`: whatever LINE-04 creates (`requirements.lock`, unit, config example) — LINE-11 adds only
  `line-controller/release/` and the generated `line-controller/lc/_version.py` (gitignored, written by the build).
- `services/robot-arm/pyproject.toml`, `services/robot-arm/uv.lock`, `services/robot-arm/deploy/robot-arm.service`,
  `services/robot-arm/deploy/arm.env.example`.
- `scripts/ot2d/ot2d.env.example` (from the documented `.env`, OT2-BRIDGE-DEPLOYMENT.md:94-120), `scripts/ot2d/requirements.lock`.
- `services/bims-capture-agent/pyproject.toml` + `uv.lock`, `capture.env.example`.
- `firmware/station-pico/VERSION_PIN.md` (SDK/firmware pins) — content owned by LINE-08.
- `src/lib/server/line/models/lab-software-release.ts`, `src/lib/server/line/models/line-device-version.ts`,
  `src/lib/server/line/version-policy.ts` (+ `.test.ts`): `classifyVersion(v): 'allowed'|'shadow_only'|'blocked'|'unknown'`, parse
  format, dev/dirty detection.
- `src/routes/line/releases/+page.server.ts`, `+page.svelte` — list/register/promote/block (`line:admin` for changes, `line:read` to view).
- `scripts/line/register-lab-release.ts`.

## 8. Feature flag behaviour

- Version format change is harmless with the flag off (strings only).
- BIMS checks run only inside Line API v1 (`/api/line/v1/*`), which exists only with `LINE_CONTROLLER_ENABLED`.
- `LINE_ALLOW_UNKNOWN_VERSIONS` (default false; forbidden on production).
- Legacy deploy paths (scp, branch checkout, installers with `--legacy`) remain available until each component's cut-over is done.

## 9. Test plan

- pytest `line-controller/release/tests`: build from a fixture repo/tag; dirty tree refused; manifest file hashes match; reproducible build
  (same tag → same hashes; normalise mtimes/permissions in tar); install into a temp root (`--root` flag for tests) creates layout,
  symlinks; failed self-test leaves `current` untouched; rollback swaps symlinks; prune keeps 5 + current + previous.
- vitest `version-policy.test.ts`: parse/format; dev/dirty → unknown; registry statuses; production refuses
  `LINE_ALLOW_UNKNOWN_VERSIONS`.
- Ingest tests (with LINE-03): blocked version → conflicts + renew `ok:false`; unknown → stored not applied; allowed → applied.
- Bench (per device, first install): install, verify heartbeat version in BIMS, rollback, reinstall; time it (G3 < 5 min); OT-2: verify
  root FS returned to read-only, daemon survives reboot.

## 10. Hardware assumptions (proposals)

- **HA-P14** The arm Pi service runs as a non-root user with a `uv` project; we can recreate it under `/opt/bims/arm` without changing
  GPIO/serial permissions (udev rules/groups may need to move into the release's `deploy/` — confirm).
- **HA-P15** The OT-2's Python version and architecture are stable across the robot software versions we run (record per robot), and
  pure-Python wheels on `PYTHONPATH` work for the daemon's dependencies (no compiled deps — confirm `pyserial`, `requests` only).
- **HA-P16** The station Pico can be put into BOOTSEL/flash mode from the LC host without opening the enclosure (USB reset or a GPIO to
  RUN/BOOTSEL), or flashing requires physical access.
- **HA-P17** Each lab device has enough disk for 5 releases (~200 MB each for arm/LC with venvs; inference).
- **HA-P18** Lab devices keep correct time (NTP or LC as time source) so `builtAt`/deploy-log times are meaningful (also LINE-12 H8).

## 11. Rollout & fallback

Per component: (1) first release built from the version currently running (capture step) so "release 1" = today's behaviour;
(2) install on one device; (3) a week of normal use; (4) remaining devices. Fallback: `rollback.sh` to the previous release; the
legacy path (scp/checkout) stays documented until all devices are on releases. BIMS registry: register today's versions as `allowed`
on day one so nothing is quarantined at cut-over.

## 12. Proposed contract changes

- **C11 (`swVersion`, README §3.1):** exact format `<component> <semver>+<sha7>` with optional `-dev.<n>` and `.dirty`; the LC's own
  events use component `lc`; device-originated events carry the **device's** component version in `swVersion` and the LC version in
  a new optional `lcVersion` field (so both are known for every event).
- **C12 (lease renew body):** `devices: [{deviceId, component, version, identity}]`; response may carry `{ok:false, reason:'blocked_version'}`.
- **C13 (new collections):** `lab_software_releases`, `line_device_versions`.
- **C14 (tags):** release tags `lab/<component>/v<semver>`.
- **C16 (LINE-04 install layout):** `/opt/line-controller/releases/<ver>/` + `current`/`previous` symlinks instead of a single
  `/opt/line-controller/venv`; the systemd unit is generated/installed from the release. Release tooling lives in
  `line-controller/release/` (inside a charter-approved new directory, so no new top-level directory is needed).

## 13. Acceptance criteria

- [ ] Every component builds from a tag with `line-controller/release/build.py`; two builds produce identical file hashes.
- [ ] LC and at least one OT-2 daemon and one capture station run from `/opt/bims/<c>/current` (or `/data/bims/ot2d/current`) and report
      `<c> <semver>+<sha7>` in heartbeats.
- [ ] Rollback demonstrated on each component in < 5 minutes, offline.
- [ ] Arm Pi live code captured into the repo; installers frozen; arm runs from a release.
- [ ] BIMS stores and does not apply events from an unknown version on production; blocked version stops new jobs.
- [ ] Each deploy has a progress.txt entry in the format above.

## 14. Open questions

1. Move `scripts/ot2-bridge.py` to `services/ot2-daemon/` now or later? (Later; keeps the diff small and existing docs valid.)
2. Should releases be published as GitHub Release assets (traceable, downloadable on devices with internet) or only built locally and
   copied? Proposed: GitHub Releases via `gh release create` by a human, artifacts also copied to the LC host as the lab's local mirror.
3. Who may promote a version to `allowed` — any `line:admin`, or only after a LINE-12 validation record is linked?
4. Signing artifacts (minisign/cosign) — worth it for ~6 devices on a private LAN? Proposed: sha256 now, signing later.
