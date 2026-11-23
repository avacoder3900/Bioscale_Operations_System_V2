# LINE-12 — Validation plan for the line controller software

**Status:** Draft, 2026-11-23 — **DRAFT FOR THE QA LEAD.** Nothing in this document is approved. The QA lead must confirm which
regulations and standards apply, the software's classification, and the acceptance criteria before any protocol is executed for record.
**Owner:** Jacob (author); QA lead (approver, to be named).
**Depends on:** all LINE PRDs (requirements and design come from them). This plan is updated as they change.

> Standards are referenced as guidance for structure. This plan does **not** claim conformity with any of them.
> - ISO 13485:2016 §4.1.6 (validation of computer software used in the QMS), §7.5.6 (validation of processes for production and
>   service provision, including software used in production), §7.5.8/§7.5.9 (identification, traceability), §4.2.5 (control of records).
> - FDA QMSR (21 CFR Part 820 as amended, effective 2026-02-02, incorporating ISO 13485:2016 by reference) — applicability to Bioscale
>   products and their regulatory status is for the QA lead to confirm.
> - ISO 14971:2019 (risk management) and ISO/TR 24971 (guidance).
> - GAMP 5 (2nd ed.) and FDA's guidance "Computer Software Assurance for Production and Quality System Software" (CSA) — risk-based,
>   critical-thinking approach to the amount of testing and documentation.
> - 21 CFR Part 11 — only if records/signatures produced here are relied on as electronic records; BIMS (not the LC) holds signatures
>   (LINE-09 §3).

---

## 1. Summary

The line controller (LC) sequences an automated cartridge filling step (arm wax fill on OT-2 robots today; other stations later),
enforces interlocks, records what happened to every cart, and uploads those records to BIMS, where they become production records.
Because its output decides whether a cart is recorded as filled and released downstream, it is **production software under ISO 13485
§7.5.6 and §4.1.6** (proposed; QA lead to confirm). This plan sets out intended use, a risk-based classification, a user requirements
outline, a hazard analysis, traceability, IQ/OQ/PQ outlines, change control and revalidation triggers, and the records to keep.

## 2. Goals

- A plan the QA lead can edit and approve, sized by risk (CSA): heavy scripted testing only where a failure could harm product
  quality or a person; unscripted/ad-hoc testing and vendor/simulator evidence elsewhere.
- Requirements, risks, design and tests linked so any change shows what must be re-tested.
- Reuse engineering tests (LINE-05 simulator suite, pytest, vitest, bench experiments LINE-13) as validation evidence where they are
  controlled (versioned, reviewed, results retained), rather than duplicating them.

## 3. Non-goals

- Not validating BIMS as a whole, the OT-2 robot software (vendor), or the cortisol assay. Interfaces to them are in scope.
- Not a machine-safety certification (LINE-09 asks for a qualified review; this plan records it as a risk control).
- Not the design-history file for the cartridge product.

## 4. Background

- Charter "Why": runs through outages; one place to audit; ISO 13485 §4.1.6/§7.5.6 validation, §7.5.8/§7.5.9 traceability, §4.2.5
  records (README §1).
- Current performance (motivation for controls, not acceptance data): 63 loops Nov 3–19, 11 completed, 25 failed, 27 stopped; 7 NO TIP
  DETECTED; 6 cart-status checks; 6 protocol deploy errors; 3 cloud/network (README §6).
- Today the record of a fill is written by Vercel functions step by step (`src/lib/server/arm-wax-fill.ts`, ~3.5k lines), with
  self-heal paths that can change cart state on a page load (LINE-10 §4). The LC moves record creation to the line with apply-once
  upload (LINE-01/03).

## 5. Design of the plan

### 5.1 Intended use statement (draft)

> The Line Controller software coordinates the automated wax filling of Brevitest cartridges on the arm wax line (robot arm, Opentrons
> OT-2 robots, station microcontrollers, barcode scanners). For each job released in BIMS it (a) admits only cartridges on the job's
> allow-list in an eligible status, (b) sequences cart handling and filling using frozen, BIMS-approved definitions (recipes,
> calibrations, motion sets, interlock limits), (c) prevents unsafe or out-of-order device actions through interlocks, (d) records
> for each cartridge whether, when, how and by which devices/software versions and operator it was filled, interrupted, rejected or
> skipped, and (e) transmits those records to BIMS exactly once. It does not decide product release; release and quality decisions
> remain in BIMS under existing procedures. Users: trained manufacturing operators and engineers.

Out of intended use (stated so tests and labelling match): R&D rehearsal modes (`rehearsal`, barcode-present-only) produce records
flagged non-production and are not validated for production use.

### 5.2 Software classification and rigor (proposed — QA lead to confirm)

| Element | Proposed category / risk | Rationale |
|---|---|---|
| LC sequencer, interlocks, event log, uploader (`line-controller/`) | GAMP Cat 5 (custom); **high** process risk (CSA "high process risk": failure could compromise product quality/ record integrity) | Decides and records fill status. |
| Device drivers (OT-2, arm, station Pico) | Cat 5; high where they report fill completion, medium otherwise | |
| Station Pico firmware hardware max on-time | Cat 5; high (H4) | Safety/quality interlock in firmware. |
| BIMS Line API v1 + applier (`src/lib/server/line/`, `src/routes/api/line/v1/`) | Cat 5; high (record integrity) | Turns events into production records. |
| BIMS lease guards and mirror pages (LINE-10) | Cat 5; medium | Prevents conflicting writes; failures detectable via conflicts. |
| Local operator panel (LINE-09) | Cat 5; medium (stop/pause correctness high, display low) | |
| Release/deploy tooling (LINE-11) | Cat 5 tooling; medium (H7) | |
| OT-2 robot software, Python, SQLite, FastAPI, Raspberry Pi OS | Cat 1/3 (infrastructure / non-configured); low — rely on vendor + IQ version recording | |
| Hardwired e-stop circuit | Not software; covered by LINE-09 safety review; recorded as a risk control here | |

Rigor mapping (CSA-style, proposed): **high** → scripted OQ tests with pre-defined expected results, independent review of results,
traceable to requirements and risks; **medium** → unscripted/exploratory testing with a summary record plus automated test runs;
**low** → vendor documentation + IQ.

### 5.3 User requirements specification (outline + initial list)

URS document: `docs/line/validation/URS-LINE.md` (to be created from this list; IDs stable). Each requirement: ID, statement,
source (charter/PRD section), risk link, priority, verification method (T = test, I = inspection, A = analysis, D = demo).

| ID | Requirement | Source | Risk | Verif. |
|---|---|---|---|---|
| URS-01 | The LC shall only fill cartridges on the job's allow-list and in an eligible status as frozen in the job package. | README §3.4; LINE-10 §5.1 | H1 | T |
| URS-02 | The LC shall read and verify each cartridge's barcode at the station before filling and shall not fill on a missing, unreadable or mismatched read. | ARM-WAX-LOOP-B; LINE-04 | H1 | T |
| URS-03 | A cartridge shall be recorded `filled` only after the filling device reports completion of every dispense for that cartridge. | LINE-04/06 | H2 | T |
| URS-04 | An interrupted fill (stop, e-stop, fault, power loss) shall be recorded as `fill_interrupted`, never `filled`. | LINE-09 §5.3, §5.6 | H2 | T |
| URS-05 | The LC shall prevent simultaneous motion of the arm and the OT-2 gantry in shared space (interlock zones from the job package). | LINE-04 | H3 | T |
| URS-06 | No solenoid shall remain energised longer than the hardware maximum on-time, independent of software. | README §4; LINE-08 | H4 | T |
| URS-07 | Bead reagent shall not be aspirated unless the mixer has stirred within the configured window and is parked as required. | LINE-08 | H5 | T |
| URS-08 | Every event shall have a unique id and per-line sequence; BIMS shall apply each event at most once and acknowledge by sequence. | README §3.1; LINE-01/03 | H6 | T |
| URS-09 | Events shall be stored durably on the LC before acknowledgement to devices/operators and retained until acknowledged by BIMS. | LINE-04 | H6 | T |
| URS-10 | The LC shall continue a leased job and record events during loss of internet connectivity, and upload them when connectivity returns. | README §1 | H6 | T |
| URS-11 | Every event shall carry the software versions of the LC and producing device; BIMS shall not apply events from unknown or blocked versions to production records. | LINE-11 §5.8 | H7 | T |
| URS-12 | Every event shall carry wall-clock time, monotonic time and clock offset; BIMS shall flag events whose clock offset exceeds a limit. | README §3.1 | H8 | T |
| URS-13 | Every operator action at the line shall be attributed to an authenticated operator from a BIMS-issued roster; no BIMS password material shall leave BIMS. | LINE-09 §5.2 | H9 | T/I |
| URS-14 | Definitions used by a job (recipe, calibration, motion sets, interlock limits) shall be frozen at job start and identified by a hash recorded with the job. | README §3.4 | H10 | T |
| URS-15 | BIMS shall refuse conflicting manual changes to devices and cartridges owned by a running job. | LINE-10 | H1, H6 | T |
| URS-16 | Stop and pause commands shall have defined effects (stop now; pause after current cart) whichever source issues them, and stops shall record a reason. | LINE-09 §5.3 | H2, H11 | T |
| URS-17 | A hardwired emergency stop shall remove motion power independent of software; the LC shall record e-stop state changes and shall not resume until reset and recovery steps are confirmed. | LINE-09 §5.6-5.7 | H11 | T/I |
| URS-18 | Lab software shall be installed only from versioned releases built from tagged commits; installs and rollbacks shall be logged. | LINE-11 | H7 | I/T |
| URS-19 | Conflicts between line events and BIMS state shall be recorded and resolved by authorised users with an audit trail. | LINE-01; LINE-10 §5.8 | H6 | T |
| URS-20 | The LC shall keep its event log for at least the record retention period agreed with QA or until BIMS confirms archival (proposed: until acknowledged + 90 days locally). | §4.2.5 | H6 | I |
| URS-21 | Tip presence shall be verified before each fill sequence where the recipe requires it, and a missing tip shall stop the cart's fill. | README §6 (NO TIP DETECTED) | H2 | T |
| URS-22 | Cartridge geometry, poses and fixtures shall come only from BIMS calibration data in the job package (no hard-coded geometry). | README §2 rule 7 | H1, H3 | I |

### 5.4 Risk analysis (ISO 14971 approach, initial hazard list)

Method: for each hazard, sequence of events → hazardous situation → harm; severity (S1 negligible … S5 catastrophic) and probability
(P1 … P5) **before** and **after** controls; risk acceptability per the company risk policy (QA lead to supply the matrix — the
numbers below are placeholders to show the method, not estimates). Risk file: `docs/line/validation/RISK-LINE.md` (to be created).
Harms considered: to the eventual user/patient via a defective cartridge (wrong or missing result), to operators (pinch, impact), and
to records (non-traceable product).

| ID | Hazard / failure | Cause examples | Effect | Controls (design → verification) |
|---|---|---|---|---|
| H1 | Wrong cart filled (not on allow-list, wrong status, wrong lot) | barcode misread; stale allow-list; manual BIMS change during job; cart swapped by hand | product from an unreleased/ineligible cart enters stock | URS-01/02 allow-list + scan verify; reservations + guards (LINE-10); status recheck by applier; conflicts on mismatch → OQ-03, OQ-15 |
| H2 | Cart marked filled but not (fully) filled | lost completion event treated as success; tip missing; protocol skipped a dispense; e-stop mid-dispense | under-filled cart released | URS-03/04/21: filled only on device completion per dispense; interrupted ≠ filled; tip check; post-fill inspection (wax inspect CV) stays a downstream control → OQ-04, OQ-05, PQ |
| H3 | Collision arm ↔ OT-2 gantry (or with fixtures) | both moving in shared zone; wrong pose from edited definition; arm sag at e-stop | operator injury (pinch/impact); equipment damage; cart damage | URS-05 zone interlock; frozen definitions (URS-14); maintenance-only setup tools (LINE-10 §5.5); e-stop review (LINE-09 D-ESTOP-2) → OQ-06, bench |
| H4 | Solenoid stuck on | software hang; driver fault; GPIO left high | coil overheating/fire; trapdoor open drops stack | hardware max on-time (LINE-08) + e-stop cuts coil supply → OQ-07 (bench), IQ check of firmware version |
| H5 | Beads settled / mixer not parked | mixer stopped (e-stop/pause) then aspirate; mixer in pipette path | wrong bead amount → assay error (bead amount delivered drives the assay signal — team analysis 2026-09-23; inference that it applies here) | URS-07 interlock; re-stir after any stop; mixer park state checked before pipette moves → OQ-08 |
| H6 | Record lost or duplicated | LC crash before write; upload retried; SD card failure; clock-ordered duplicate; force-released lease | non-traceable or double-counted product | URS-08/09/10/19: write-ahead SQLite, eventId apply-once, ackSeq, unsynced keeps lease, conflicts; UPS → OQ-09…OQ-12, OQ-19 |
| H7 | Wrong software version running | ad-hoc patch; failed deploy; rollback not noticed | unvalidated behaviour in production | URS-11/18; release registry; unknown/blocked → not applied; IQ records → OQ-13, IQ |
| H8 | Clock error | RTC drift, no NTP during outage, wrong timezone | wrong time order / expiry calculations (e.g. wax age, cooling) | monoMs + clockOffsetMs; BIMS flags offset > limit; LC time source (HA-P18) → OQ-14 |
| H9 | Unattributed or impersonated operator action | shared PIN; roster not revoked | accountability gap | URS-13 roster TTL, lockout, revocation → OQ-16 |
| H10 | Definition changed mid-job | Teach/Calibrate edit applied live | inconsistent fills within a job | URS-14 frozen package + hash; edits apply next job → OQ-17 |
| H11 | Stop not effective / unexpected restart | software stop ignored; remote resume; reset restarts motion | operator injury | URS-16/17; hardwired e-stop; no remote resume; reset ≠ restart → OQ-18, bench E1–E2 (LINE-09) |
| H12 | Cloud outage or slow network during job | Starlink drop | today: stalled loop (86–130 s observed) | LC runs locally (URS-10) → OQ-10 |

Residual risk review, benefit-risk statement and the risk management report are the QA lead's (ISO 14971 §7–§9).

### 5.5 Traceability matrix approach

- One machine-readable file `docs/line/validation/trace.yaml`:
  ```yaml
  - urs: URS-03
    risks: [H2]
    design: [LINE-04 §x.y, LINE-06 §x.y]
    code: [line-controller/sequencer/fill.py, line-controller/drivers/ot2.py]
    tests: [OQ-04, "pytest line-controller/tests/sim/test_fill_completion.py::test_lost_completion_event"]
  ```
- A small script (`line-controller/tools/trace_check.py`, new) fails CI if any URS has no test, any high-risk control has no scripted
  OQ test, or a referenced test id does not exist (pytest node ids are checked by collection).
- Tests reference their URS ids in docstrings (`"""URS-03, H2"""`) so the matrix can be regenerated and diffed.
- The matrix is rendered to a table in the validation report (PDF/print) for the record.

### 5.6 IQ / OQ / PQ outlines

**IQ — Installation qualification** (per device and for BIMS; protocol `IQ-LINE-001`):
- Hardware identity: LC host model/serial, UPS model, Ethernet (not Wi-Fi) for LC/arm Pi/OT-2s (README Phase-0), station Pico board
  ids, e-stop components as built vs drawing (LINE-09).
- Software: each component installed from a release; `MANIFEST.json` file hashes verified on the device; version reported in BIMS
  equals the release registry entry (`allowed`); env file present with required keys (values not recorded — secrets); systemd units
  match the release; time sync configured; disk encryption state (HA-P9).
- BIMS: deployment commit for the release under test recorded (CLAUDE.md deployment log); `LINE_CONTROLLER_ENABLED` state; indexes
  present (`scripts/ensure-indexes.ts` report clean); permissions assigned per LINE-10 §5.9.
- OT-2: robot software version, pipette serials, calibration status recorded (vendor software, Cat 1/3).
- Acceptance: all checks pass or deviations are documented and assessed.

**OQ — Operational qualification** (protocol `OQ-LINE-001`): demonstrate each requirement across its operating range, mostly
**in simulation (LINE-05)** plus targeted bench experiments.

- Simulator evidence: the LINE-05 log-replay suite run against the released LC version (version recorded), with its fake drivers
  replaying recorded timing; the full suite result (pass/fail per test, logs) is attached. The suite itself must be under change control
  (tagged with the release) and its fakes validated against recordings (LINE-05 states how; QA to accept the approach).
- Scripted OQ tests (high risk), each with steps, expected results, actual results, pass/fail, tester, date:
  - OQ-01 job start with valid/invalid package hash; OQ-02 lease take/renew/expiry;
  - OQ-03 allow-list: off-list cart, wrong status, duplicate scan, unreadable barcode → not filled (sim + bench with real scanner);
  - OQ-04 fill completion only on device completion; lost completion event; OQ-05 tip missing → stop;
  - OQ-06 arm/gantry zone interlock (sim + bench at low speed); OQ-07 solenoid max on-time with firmware held high (bench, scope);
  - OQ-08 mixer interlock; OQ-09 LC kill -9 / power loss mid-cart → no lost/duplicated records after restart;
  - OQ-10 internet loss 5 min / 2 h mid-job → job continues, upload completes, ackSeq catches up; OQ-11 duplicate upload of the same
    batch → applied once; OQ-12 out-of-order batches;
  - OQ-13 unknown/blocked version → not applied, alert; OQ-14 clock offset beyond limit → flagged;
  - OQ-15 BIMS manual change attempts on reserved carts/devices → refused (LINE-10 table, sampled per row);
  - OQ-16 operator roster: revoked user, lockout, expired roster; OQ-17 definition edit mid-job → next job only;
  - OQ-18 stop/pause/e-stop from each source at each sequencer step (sim matrix + bench sample); reset does not restart motion;
  - OQ-19 conflict creation and resolution with audit trail.
- Medium/low items: exploratory test sessions with a charter and summary record (CSA unscripted testing).

**PQ — Performance qualification** (protocol `PQ-LINE-001`): production-representative loops with real materials, trained operators,
normal environment.
- N production loops (proposed **N = 10 loops over ≥ 3 days, ≥ 2 operators, ≥ 2 wax lots, ≥ 120 carts total** — QA lead to set N
  from the risk level and a statistical rationale, e.g. success-run / attribute sampling).
- Acceptance criteria (proposed):
  - 100% of carts have a complete record in BIMS (one per cart, no duplicates, all required fields, versions, operator);
  - 0 carts recorded `filled` that downstream wax inspection finds unfilled/under-filled (H2); every interrupted cart recorded
    `fill_interrupted`;
  - 0 carts filled that were not on the allow-list (H1);
  - 0 unresolved sync conflicts at end of PQ; all conflicts explained;
  - loop completion rate ≥ target agreed with production (baseline Nov 3–19: 11/63 completed — the target is a business decision);
    every stop has a recorded reason;
  - at least one planned internet outage of ≥ 15 min during a loop with no data loss;
  - fill quality (wax volume/coverage per the existing inspection method) within current specifications.
- Deviations handled per the deviation procedure; PQ report summarises results vs criteria.

### 5.7 Records and evidence to keep

Stored in the document control system (BIMS Documents, or as QA directs) with version and approval:
- Validation plan (this document, approved), URS, risk file and risk management report, design references (LINE PRDs at the validated
  commit), traceability matrix (rendered).
- IQ/OQ/PQ protocols (approved before execution) and executed copies with raw data: test logs, simulator suite output, screenshots,
  scope captures for timing tests, BIMS record exports, deviation reports.
- Release records: release registry entries, artifact sha256s, tags, progress.txt deployment entries (LINE-11 §5.7).
- Safety review record for the e-stop (LINE-09).
- Training records for operators/engineers on the line SOP and panel.
- Validation summary report with the release(s) validated and the statement of fitness for intended use (QA approval).
- Retention per the QMS record retention procedure (§4.2.5); event data retention per URS-20.

### 5.8 Change control and revalidation triggers

All changes to validated components go through change control (change request → impact assessment against `trace.yaml` → targeted
re-test → approval → release). Revalidation (scope set by impact assessment) is triggered by:
- any change to LC sequencer, interlocks, event log, uploader, drivers or station firmware (new release of `lc`, `arm`, `ot2d`, `pico`);
- changes to Line API v1 contract, event catalog, applier, or apply-once logic (BIMS side);
- changes to interlock parameters or recipe structure that the LC interprets (parameter value changes within validated ranges via
  BIMS definitions → no revalidation, but recorded with the job package hash — QA to confirm);
- OT-2 robot software upgrade, Python/OS major upgrade on any lab device, LC host replacement;
- hardware changes: new station, e-stop circuit changes, cartridge design change (welded acrylic — README §2 rule 7) or new fixtures;
- a deviation, complaint or CAPA implicating the line;
- periodic review (proposed annually) even without changes.
Emergency changes (e.g. a hotfix) may be deployed under an expedited change with retrospective testing within an agreed window; the
version stays `shadow_only` or is explicitly allowed by QA (LINE-11 §5.8).

## 6. Existing files touched

None. (Documentation only. Validation artifacts are new files under `docs/line/validation/`.)

## 7. New files

- `docs/line/validation/URS-LINE.md`, `RISK-LINE.md`, `trace.yaml`, `IQ-LINE-001.md`, `OQ-LINE-001.md`, `PQ-LINE-001.md`,
  `VALIDATION-REPORT-TEMPLATE.md` (all drafts for QA).
- `line-controller/tools/trace_check.py` + `line-controller/tests/test_trace_check.py`.

## 8. Feature flag behaviour

Validation applies to the configuration where `LINE_CONTROLLER_ENABLED=true` and a loop has `driver = 'line-controller'`. Shadow
operation (events stored, not applied — LINE-11 `shadow_only`) is an engineering/OQ mode and produces no production records.
Production use of the line controller is **not permitted before the PQ report is approved** (proposed; QA lead decides).

## 9. Test plan

This document *is* the test plan at the system level. Engineering test suites (pytest, vitest, LINE-05 simulator) run in CI on every
commit; for validation they are run against the tagged release and their outputs archived.

## 10. Hardware assumptions

Uses HA entries from other PRDs; adds:
- **HA-P19** The downstream wax inspection (CV wax verdict) can detect an unfilled or under-filled cart with a known detection rate, so
  it can be counted as a risk control for H2 (needs data; otherwise H2 relies on the LC alone).
- **HA-P20** A planned internet outage can be simulated safely at the lab (unplug the Starlink uplink or block at the router) without
  affecting other lab systems that need the internet.

## 11. Rollout & fallback

Validation sequence aligns with REASSEMBLY cut-over: shadow (engineering + OQ simulation) → one loop (OQ bench + first PQ loops) → one
shift (PQ) → default (after PQ report approval). Fallback to today's browser/arm-pi drivers is the documented contingency; those paths'
own validation status is the QA lead's to assess (inference: not formally validated today).

## 12. Proposed contract changes

- **C15:** job package records `packageHash` (exists) **and** the validated release set it expects (`expects: {lc, arm, ot2d, pico}`),
  so a job refuses to start on an unvalidated combination (production BIMS only).

## 13. Acceptance criteria (for this plan)

- [ ] QA lead named; applicability of ISO 13485 §4.1.6/§7.5.6, QMSR, Part 11 confirmed or corrected in writing.
- [ ] Classification table (§5.2) approved.
- [ ] URS created from §5.3 with stable IDs; risk file created with the company risk matrix.
- [ ] trace.yaml + trace_check in CI.
- [ ] IQ/OQ/PQ protocols approved before execution.

## 14. Open questions

1. Is the LC considered production software (§7.5.6) only, or also QMS software (§4.1.6) because it creates quality records? (Likely
   both; QA lead.)
2. Do the existing browser/arm-pi paths need retrospective validation if they remain the fallback?
3. What PQ N and confidence/reliability does the company risk policy require for a high-risk process?
4. Can simulator results count as OQ evidence for timing-dependent behaviour, or must a subset be repeated on hardware? (Proposed:
   simulator for logic coverage; hardware sample for each high-risk control.)
5. Where are validation records stored (BIMS Documents vs a separate eQMS)?
