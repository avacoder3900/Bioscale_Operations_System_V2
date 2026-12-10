/**
 * Step Program — the experimental "Robot Arm Mode" run format (STEP-PROGRAM-1).
 *
 * THE CONTRACT every piece of the experimental mode shares: the BIMS compiler
 * writes it, the BIMS safety check and simulator read it, the OT-2 runner
 * (services/ot2-step-runner, Python) executes it. Spec:
 * docs/prds/STEP-PROGRAM-1-EXPERIMENTAL-ARM-MODE.md. Change this file only
 * together with the spec, the checker, the simulator and the runner.
 *
 * Units: mm, µL, µL/s, mm/s, seconds unless a name says otherwise (…Ms = ms).
 * Coordinates are OT-2 deck frame, the same frame the .py's types.Point uses.
 * Every Z in a step is the TIP END height when a tip is on (as move_to() places
 * it), exactly like the protocol; the runner sends it to moveToCoordinates as is.
 *
 * Nothing here imports server code: the file is shared by browser, server and
 * the vector tests, and mirrored by hand in services/ot2-step-runner/program.py.
 */

export const STEP_PROGRAM_SCHEMA = 'bims.step-program/1' as const;

/** The two tracks. Each runs its steps in order; tracks run side by side and meet only at signals. */
export type TrackName = 'ot2' | 'arm';

// ── Runtime values ──────────────────────────────────────────────────────────
//
// A program is compiled ahead of time, so almost everything is a plain number.
// The few things only known while running are NAMED VARIABLES, set by exactly
// one kind of step and read by later ones:
//   adjust            {x,y} mm   set by probeTip; added to every point with applyAdjust
//   sourceVolume      µL         the wax tube's contents; set at start, changed by aspirate/dispense-back/blowout
//   holding           µL         what the tip holds; changed by aspirate/dispense/blowOut/dropTip
//   tipIndex          int        next tip in the rack; changed by pickUpTip 'next'
//   cart.<i>.barcode  string     set by scanBarcode
//   cart.<i>.decision 'fill'|'skip'  set by checkCart
// Variable names are fixed by this list; the checker refuses any other name.
export type VarName =
	| 'adjust'
	| 'sourceVolume'
	| 'holding'
	| 'tipIndex'
	| `cart.${number}.barcode`
	| `cart.${number}.decision`;

export interface Point3 {
	x: number;
	y: number;
	z: number;
}

/** Named regions of the deck. The checker derives a step's zone from its coordinates; the compiler also states it. */
export type ZoneName = 'stage' | 'calibrator' | 'tube' | 'tiprack' | 'trash' | 'scan' | 'home' | 'open';

/** An axis-aligned box in deck coordinates (z range included). */
export interface ZoneBox {
	name: ZoneName;
	min: Point3;
	max: Point3;
}

// ── Steps ───────────────────────────────────────────────────────────────────

interface StepBase {
	/** Unique in the program, stable across edits: e.g. "ot2.c2.fill.b1.h3.down". */
	id: string;
	/** Title Case label shown in BIMS ("Dispense W4", "Lift", "Play Grab"). */
	label: string;
	/** Optional grouping shown in BIMS: "Start-Up", "Cart 2", "Wind-Down". */
	group?: string;
}

// OT-2 track ───────────────────────────────────────────────────────────────

/** Home all axes (robot `home`, no params). */
export interface HomeStep extends StepBase {
	type: 'home';
}

/**
 * The LIFT RULE: Z-only home of the pipette mount, all the way up (robot
 * `home` with axes [rightZ|leftZ] — exactly what the .py's lift() sends).
 * The plunger never moves (wax may be in the tip).
 */
export interface LiftStep extends StepBase {
	type: 'lift';
	/**
	 * liftMode 'safeHeight' only (spec §6.6): rise straight up to this Z instead
	 * of the full Z home. Omitted = the full Z home (today's rule, the default).
	 */
	toZ?: number;
}

/**
 * Park the tip IN the wax tube at the aspirate height for what it holds (the
 * .py's park(): tube_depth_for(sourceVolume, max(holding, aspirate_remainder)),
 * falling back to the floor + min_tip_clearance). A planned move (moveToWell).
 */
export interface ParkStep extends StepBase {
	type: 'park';
	well: string;
	/** The aspirate remainder, µL (the floor for "what it holds"). */
	remainder: number;
}

/**
 * Move the pipette (tip end) to a point (robot `moveToCoordinates`).
 * direct=false is the .py's PLANNED move_to (engine: up/over/down; from a lifted
 * gantry that is XY at the top, then straight down). direct=true = force_direct.
 */
export interface MoveStep extends StepBase {
	type: 'move';
	to: Point3;
	/** Add the probed tip adjust (x, y) to `to` at run time. */
	applyAdjust?: boolean;
	direct: boolean;
	/** mm/s; omitted = robot default. */
	speed?: number;
	/** The zone the target is in (the checker recomputes and must agree). */
	zone: ZoneName;
}

/** Move to a labware well (robot `moveToWell`), e.g. the tube top. */
export interface MoveToWellStep extends StepBase {
	type: 'moveToWell';
	labware: 'tiprack' | 'tuberack';
	/** A rack well. 'held' (Safe Stop only, reagent programs): the tube the tip last aspirated from (HELD_WELL). */
	well: string;
	origin: 'top' | 'bottom';
	/** Offset from the origin, mm (z negative = below the top). */
	offset: Point3;
	speed?: number;
}

/**
 * Pick up a tip (robot `pickUpTip`). well 'next' = the rack's next unused tip,
 * from `tipIndex` (the runner keeps the .py's tracker file in step, see spec §7.5).
 */
export interface PickUpTipStep extends StepBase {
	type: 'pickUpTip';
	well: 'next' | string;
}

/** Drop the tip in the fixed trash (robot `moveToAddressableAreaForDropTip` + `dropTipInPlace`). */
export interface DropTipStep extends StepBase {
	type: 'dropTip';
}

/**
 * Aspirate. Location rules (the .py's aspirate(volume, source_well.top(-below_rim))):
 *  - depth 'tubeModel': below_rim from the program's tubeModel and the TUBE
 *    LEDGER (see TubeModel) for this volume (spec §6.3);
 *  - depth {belowTop}: a fixed depth below the tube top.
 * The runner sends the engine's own `aspirate` command — {pipetteId, labwareId,
 * wellName, wellLocation:{origin:'top', offset:{x:0,y:0,z:-below_rim}}, volume,
 * flowRate} — exactly what the protocol sends, so the engine prepares the
 * plunger itself (decided at integration 2026-12-04).
 */
export interface AspirateStep extends StepBase {
	type: 'aspirate';
	volume: number;
	/** µL/s */
	flowRate: number;
	well: string; // tube rack well, 'A3' for wax
	depth: 'tubeModel' | { belowTop: number };
	/** Always true: real fills only (2026-12-07). The runner refuses a step with draw false. */
	draw: true;
}

/** Dispense in place (robot `dispenseInPlace`) where the tip is now. */
export interface DispenseStep extends StepBase {
	type: 'dispense';
	volume: number;
	flowRate: number;
	/** Always true: real fills only (2026-12-07). */
	draw: true;
	/** For logs and cart bookkeeping: the hole this dispense fills, e.g. "W4". */
	hole?: string;
	/**
	 * The tube the dispensed liquid came from (reagent programs: 'D3'…'D6'); the
	 * TUBE LEDGER drops that tube's volume. Omitted = setup.tubeModel.well (wax).
	 */
	source?: string;
	/** 1-based cart number in the loop, when the dispense is into a cart. */
	cart?: number;
}

/** Dispense into a labware well (robot `dispense` with a well location) — the settle ritual's .25 µL drip-back. */
export interface DispenseToWellStep extends StepBase {
	type: 'dispenseToWell';
	volume: number;
	flowRate: number;
	labware: 'tuberack';
	well: string;
	origin: 'top';
	offset: Point3;
	/** Always true: real fills only (2026-12-07). */
	draw: true;
}

/**
 * Blow out at a labware well (robot `blowout`). Sets holding to 0.
 * Skipped (a note, no command) when the tip physically holds nothing — the
 * .py's `if holding and wax` on the Wind-Down blow-out.
 */
export interface BlowOutStep extends StepBase {
	type: 'blowOut';
	labware: 'tuberack';
	/** A tube well. 'held' (Safe Stop only, reagent programs): the tube the tip last aspirated from (HELD_WELL). */
	well: string;
	flowRate: number;
	/** Always true: real fills only (2026-12-07). */
	draw: true;
	/** Omitted = 'top' (wax). Reagent: 'bottom' with offset z 2.4, the .py's blow_out(source_well.bottom(2.4)). */
	origin?: 'top' | 'bottom';
	/** Offset from the origin, mm. Omitted = {0,0,0}. */
	offset?: Point3;
}

/**
 * The well name a Safe Stop's moveToWell / blowOut may use instead of a tube:
 * the runner (and the simulator) resolve it to the tube the tip last aspirated
 * from, or setup.tubeModel.well when nothing was aspirated yet. Refused outside
 * the Safe Stop.
 */
export const HELD_WELL = 'held' as const;

/** Touch tip (robot `touchTip`). Without speed / radius the runner sends 60 mm/s and 1, the protocol API 2.19 defaults the recordings show. */
export interface TouchTipStep extends StepBase {
	type: 'touchTip';
	labware: 'tuberack';
	well: string;
	/** v_offset, mm (the wax .py uses -2.3; the reagent .py's touch_tip() takes the API default -1). */
	vOffset: number;
	/** mm/s (CompileOptions.touchTipSpeed); absent in programs compiled before 2026-12-08. */
	speed?: number;
	/** Fraction of the well radius (CompileOptions.touchTipRadius); absent in programs compiled before 2026-12-08. */
	radius?: number;
}

/** Wait (runner-local sleep; logged as a step). */
export interface DelayStep extends StepBase {
	type: 'delay';
	seconds: number;
}

/**
 * The tip calibrator probe — the .py's pick_up_and_calibrate_tip(pick_up=False)
 * probe + reject/retry rules, run on the OT-2 (serial over USB + 0.1 mm moves).
 * Sets `adjust`. Spec §6.4 is the algorithm, verbatim from the protocol.
 */
export interface ProbeTipStep extends StepBase {
	type: 'probeTip';
	calibrator: { x: number; y: number; z: number };
	maxAdjust: number;
	/** When the probe is rejected, drop the tip, pick up the next one and probe again (once). */
	retryWithFreshTip: boolean;
	/** use_tip_calibration=false: skip the probe, adjust = {0,0}. */
	enabled: boolean;
	/**
	 * Where the sweeps start and where the tip leaves the fixture, relative to
	 * the calibrator (mm). Omitted = the wax p20 tip's: X start (-0.6, -6.5),
	 * Y start (+8.829, -7.5), exit (+2, +1). The reagent p300 tip's X start is
	 * (-1.4, -7.0) (Reagent_Filling_GEN7_ArmStage.py _probe_once).
	 */
	geometry?: ProbeGeometry;
}

export interface ProbeGeometry {
	xStart: { dx: number; dy: number };
	yStart: { dx: number; dy: number };
	exit: { dx: number; dy: number };
}

/** The wax p20 tip's probe geometry (the default when a probeTip step has none). */
export const WAX_PROBE_GEOMETRY: ProbeGeometry = {
	xStart: { dx: -0.6, dy: -6.5 },
	yStart: { dx: 8.829, dy: -7.5 },
	exit: { dx: 2, dy: 1 }
};

/**
 * Read a cart barcode. source 'ot2-scanner' = the gantry scanner, through the
 * bridge daemon's local POST /bridge/scan (the runner never opens the port);
 * 'arm-chute' = the arm Pi's own scanner, POST /barcode/scan over the cable.
 * Sets cart.<cart>.barcode ('' when nothing was read).
 */
export interface ScanBarcodeStep extends StepBase {
	type: 'scanBarcode';
	cart: number;
	source: 'ot2-scanner' | 'arm-chute';
	timeoutMs: number;
}

/**
 * Ask BIMS whether cart <cart> may be filled (the same rules as the protocol
 * mode's cartScanProblem). Sets cart.<cart>.decision. offline = what to do when
 * BIMS cannot be reached within timeoutMs: 'pause' (default) or 'skip'.
 */
export interface CheckCartStep extends StepBase {
	type: 'checkCart';
	cart: number;
	timeoutMs: number;
	offline: 'pause' | 'skip';
	/**
	 * Cart Check 'Pre-fetched' only (spec §14.22). Omitted = Live, today's
	 * blocking call. Present = the runner decides on the Pi from the cart
	 * snapshot BIMS hands out with the assignment (RunnerAssignment.cartSnapshot,
	 * rules in src/lib/step-program/cart-check.ts), and asks BIMS live (timeoutMs,
	 * offline) only when the snapshot is missing, older than maxAgeS, or does not
	 * know the barcode. BIMS re-checks every Pi decision when its event arrives.
	 */
	prefetch?: { maxAgeS: number };
}

// Arm track ───────────────────────────────────────────────────────────────

/**
 * Play one arm animation on the arm Pi over the cable. BIMS composes the JSONL
 * at compile time (composeAnimationJsonl, the same frames Play would send, its
 * lead-in starting from `startPose`). The runner uploads every recording to the
 * Pi when the run starts (POST /recordings/restore), then for this step:
 * pre-checks (torque on, temperatures, replay_fire when fires) → POST
 * /replay/start {source, enforce_preflight:true, preflight_tolerance_steps:50}
 * → waits for /sessions/active to clear → arrival check (servos 1–5 within
 * arrivalTolerance of endPose; a miss STOPS the run, spec §7.4).
 */
export interface PlayArmStep extends StepBase {
	type: 'playArm';
	animation: { kind: 'move_set' | 'sequence'; id: string; name: string };
	/** Recording name on the Pi, unique per program: "sp-<programHash8>-<stepId>". */
	recording: string;
	jsonl: string;
	frameCount: number;
	durationS: number;
	/** Servo goals 1..6 the JSONL starts from / ends at. */
	startPose: number[];
	endPose: number[];
	/** Steps; 150 like the retired protocol mode's arrival check. */
	arrivalTolerance: number;
	/** The animation carries solenoid / conveyor fires: replay_fire must be on. */
	hasFires: boolean;
}

/** Pulse a trapdoor solenoid (arm Pi POST /gpio/pulse). A = Bottom = BCM 17, B = Top = BCM 27. */
export interface FireStep extends StepBase {
	type: 'fire';
	pin: 17 | 27;
	ms: number;
}

/** Run the conveyor for ms (arm Pi POST /conveyor/pulse), waiting until it stops. */
export interface ConveyorStep extends StepBase {
	type: 'conveyor';
	ms: number;
}

// Either track ─────────────────────────────────────────────────────────────

/** Mark a sync point reached. Each signal name is emitted by exactly one step. */
export interface SignalStep extends StepBase {
	type: 'signal';
	name: string;
}

/** Block this track until `name` has been signalled (by the other track). */
export interface WaitForStep extends StepBase {
	type: 'waitFor';
	name: string;
	/** Optional: fail the run if the wait exceeds this (seconds). Omitted = wait forever (Pause/Stop still work). */
	timeoutS?: number;
}

/**
 * Branch on a cart decision. The variable must be set before this step on
 * every path (checker: happens-before). Both branches stay on this track.
 */
export interface IfDecisionStep extends StepBase {
	type: 'ifDecision';
	cart: number;
	fill: Step[];
	skip: Step[];
}

/** A planned operator stop point: the run pauses here until Resume. */
export interface PausePointStep extends StepBase {
	type: 'pausePoint';
	message: string;
}

/** A log line in the Movement Log (no motion). */
export interface NoteStep extends StepBase {
	type: 'note';
	text: string;
}

/**
 * Bookkeeping BIMS applies when the runner's event reaches it: the cart was
 * filled (all its holes dispensed) or skipped. No motion.
 */
export interface CartOutcomeStep extends StepBase {
	type: 'cartOutcome';
	cart: number;
	outcome: 'filled' | 'skipped';
}

export type Ot2Step =
	| HomeStep
	| LiftStep
	| ParkStep
	| MoveStep
	| MoveToWellStep
	| PickUpTipStep
	| DropTipStep
	| AspirateStep
	| DispenseStep
	| DispenseToWellStep
	| BlowOutStep
	| TouchTipStep
	| ProbeTipStep
	| ScanBarcodeStep
	| CheckCartStep;

export type ArmStep = PlayArmStep | FireStep | ConveyorStep;

export type CommonStep = SignalStep | WaitForStep | IfDecisionStep | PausePointStep | NoteStep | DelayStep | CartOutcomeStep;

export type Step = Ot2Step | ArmStep | CommonStep;
export type StepType = Step['type'];

/** Which step types each track may hold (the checker enforces it). */
export const OT2_ONLY: StepType[] = [
	'home', 'lift', 'park', 'move', 'moveToWell', 'pickUpTip', 'dropTip', 'aspirate', 'dispense',
	'dispenseToWell', 'blowOut', 'touchTip', 'probeTip', 'scanBarcode', 'checkCart'
];
export const ARM_ONLY: StepType[] = ['playArm', 'fire', 'conveyor'];

/** What a program fills. */
export type Fluid = 'wax' | 'reagent';

/** How BIMS compiles a program (the Teach page's New Step Program form). */
export interface CompileOptions {
	/** Number of carts the loop serves (1–24). */
	carts: number;
	/**
	 * Real fills only (2026-12-07): no dry rehearsal. 'reagent' compiles
	 * Reagent_Filling_GEN7_ArmStage.py instead (compileArmReagentLine); it forces
	 * liftMode 'home' until the p300 tip-end height after a Z home is measured.
	 */
	fluid: Fluid;
	/** 'home' = today's lift rule (Z home before every station move). 'safeHeight' = travel at safeTravelZ when the checker can prove the arm is clear (spec §6.6). */
	liftMode: 'home' | 'safeHeight';
	safeTravelZ?: number;
	/**
	 * Rows filled per trip to the wax tube (default 1 = the .py). 2 = two whole rows share a trip when they fit
	 * with at least 3 µL held back (that trip holds back less than the aspirate remainder); a safe lift between them.
	 */
	rowsPerTrip?: 1 | 2;
	/** Home all axes at the end (default no since 2026-12-08; the runner homes in its setup when needed). */
	finalHome: boolean;
	/** The arm's withdraw play also carries the next cart's grab (ArmWaxFillSettings.chainGrab). */
	chainGrab: boolean;
	scanSource: 'ot2-scanner' | 'arm-chute';
	lookahead: number;
	/** Override any fixed delay by its delay key (spec §6.5), seconds. */
	delays?: Record<string, number>;
	/**
	 * Cart Check (spec §14.22): omitted or 'live' = ask BIMS for every cart
	 * (today's behaviour, the default); 'prefetched' = decide on the Pi from a
	 * snapshot. Only 'prefetched' is ever written into a program.
	 */
	cartCheck?: 'live' | 'prefetched';
	/** Pre-fetched only: snapshot age (s) after which the runner asks BIMS live again. */
	cartCheckMaxAgeS?: number;
	/** Touch tip speed, mm/s (1–80); absent = 60. */
	touchTipSpeed?: number;
	/** Touch tip radius, fraction of the well radius (0.1–1); absent = 1. */
	touchTipRadius?: number;
}

// ── The program ─────────────────────────────────────────────────────────────

export interface LabwareSetup {
	role: 'tiprack' | 'tuberack';
	slot: string; // '11', '10'
	loadName: string;
	/** The full Opentrons labware definition JSON (from labware_definitions). */
	definition: unknown;
	/** Per-robot rack offset (arm_line_labware_offsets), applied as a run labware offset. */
	offset: Point3;
}

/** The program kind, one per .py a compiler mirrors. */
export type ProgramKind = 'arm-wax-line' | 'arm-reagent-line';

/**
 * The .py's source_height lookup + tube constants (spec §6.3).
 *
 * TUBE LEDGER (decided at integration 2026-12-04): every aspirate/park depth is
 * computed from the .py's own bookkeeping, not from the physical variables:
 *   ledgerSource  starts at setup.sourceVolume and drops ONLY by each cart
 *                 dispense step's volume; drip-back and blow-out
 *                 never change it;
 *   ledgerHolding is set to the volume of each aspirate, and cleared by
 *                 cartOutcome 'filled', blowOut and dropTip.
 * aspirate: tube_depth_for(ledgerSource, volume); park: tube_depth_for(ledgerSource,
 * max(ledgerHolding, remainder)) with the floor fallback. The physical
 * sourceVolume / holding variables still drive the live guards.
 * Reagent (several tubes): ledgerSource is kept per tube well, starting at
 * setup.sourceVolumes; a cart dispense drops its `source` tube.
 * aspirate on a 'clamped' model: aspirate_depth_below_rim(ledgerSource[well], volume).
 * Reference implementation: src/lib/step-program/tube-model.ts.
 */
export interface TubeModel {
	well: string; // 'A3'
	/**
	 * Tube rim z and bottom z in deck frame. Wax: from the loaded labware (+ offset).
	 * 'clamped' (reagent): the .py's own fixed constants (TUBE_RIM_HEIGHT 89.0,
	 * TUBE_BOTTOM_HEIGHT 48.2), used only to work out the depth below the rim;
	 * the tip goes that far below the loaded labware's top.
	 */
	rimZ: number;
	bottomZ: number;
	/** µL → liquid height above the bottom, mm. Keys ascending. */
	table: [number, number][];
	/**
	 * How the table is read. Omitted = the wax .py: bisect, refused past the
	 * table, depth null past maxDepthBelowRim. 'clamped' = the reagent .py's
	 * liquid_height: interpolated, clamped to the table's ends, and the aspirate
	 * depth is rim - max(bottom + h(source - volume) - cover, bottom + minTipClearance),
	 * never refused (aspirate_depth_below_rim).
	 */
	lookup?: 'clamped';
	/** aspirate_cover (2 mm) and the max depth below the rim (50.25 mm). */
	coverMm: number;
	maxDepthBelowRim: number;
	minTipClearance: number;
	deadVolume: number;
}

export interface StepProgram {
	schema: typeof STEP_PROGRAM_SCHEMA;
	/** Set by BIMS; not part of the hashed content's meaning but included in it. */
	meta: {
		name: string;
		kind: ProgramKind;
		/** Real fills only (2026-12-07): no dry rehearsal. 'reagent' = kind 'arm-reagent-line'. */
		fluid: Fluid;
		carts: number;
		compiledAt: string; // ISO
		compiledBy: string; // username
		compilerVersion: string;
		/** Where every input value came from (for the Teach page and audits). */
		inputs: Record<string, unknown>;
	};
	robot: { id: string; name: string; slot: string };
	setup: {
		pipette: { name: 'p20_single_gen2' | 'p300_single_gen2'; mount: 'right' | 'left' };
		labware: LabwareSetup[];
		/** Max µL the tip may hold (the .py's 20 µL per aspiration, 21 µL tip capacity). */
		maxPerAspiration: number;
		tipCapacity: number;
		/** Index of the first tip this run may use (BIMS tip cursor). */
		firstTipIndex: number;
		/** firstTipIndex was set by hand in BIMS: use it even when the robot's tracker is further on (the .py's bims_tip_exact). */
		tipIndexExact: boolean;
		/** The rack was refilled before this run: start from A1 and reset the tracker. */
		tiprackRefilled: boolean;
		tipsInRack: number;
		/**
		 * The wax tube's starting contents (dead volume + carts × cart volume, as the .py computes).
		 * Reagent: the sum of sourceVolumes (the physical total the live guards read).
		 */
		sourceVolume: number;
		/** The wax tube; reagent: the first tube's model (tubeModels[0]). */
		tubeModel: TubeModel;
		/** Reagent only: one model per tube (well D3…D6). Omitted = tubeModel is the only tube. */
		tubeModels?: TubeModel[];
		/** Reagent only: each tube's starting contents, µL, by well (the .py's source_volumes). */
		sourceVolumes?: Record<string, number>;
		/**
		 * Which tip tracker file the runner keeps in step (spec §7.5). Omitted = the wax
		 * .py's /data/tip_tracker_<host>.json; 'reagent' = /data/tip_tracker_reagent_<host>.json.
		 */
		tipTracker?: 'reagent';
	};
	/** Regions the checker and the runner's live guard use. */
	zones: ZoneBox[];
	/** Z at or above which the gantry is "lifted" (the Z-home height, minus a margin). */
	liftedZ: number;
	/**
	 * liftMode 'safeHeight' only: the lowest Y a Safe Travel lift, or a planned move that starts from one,
	 * may reach. It is the tip calibrator's Y (Alejandro, 2026-12-08), so safe-height travel never heads toward the arm.
	 * The checker refuses a program that breaks it; the runner does a full Z home instead.
	 */
	safeTravelMinY?: number;
	/** Deck reach the checker enforces (from the OT-2 deck definition). */
	bounds: { min: Point3; max: Point3 };
	tracks: { ot2: Step[]; arm: Step[] };
	/**
	 * Stop / Safe Stop cleanup the runner performs from wherever the run is
	 * (spec §7.3): lift → tube top → blow out if holding (wax) → lift → drop tip → home.
	 * Reagent: the tube is 'held' (the tube the tip last drew from), blown out at its bottom + 2.4.
	 * Present so the checker can prove it valid and BIMS can show it.
	 */
	safeStop: Step[];
	runner: {
		/** OT-2 commands the runner may queue ahead of the one it waits on (spec §7.2). 1 = no lookahead; default 3 since 2026-12-08. */
		lookahead: number;
		/** Arm Pi over the cable. */
		armPiUrl: string; // 'http://169.254.42.1:8000'
		/** Pause the run when the arm Pi has not answered for this long. */
		armLinkLostMs: number;
	};
}

/** What BIMS stores alongside a checked program. */
export interface CheckResult {
	ok: boolean;
	errors: CheckIssue[];
	warnings: CheckIssue[];
	checkerVersion: string;
	checkedAt: string;
	/** Simulation summary: worst-case tips, wax, per-track planned seconds. */
	summary: {
		tipsWorstCase: number;
		waxNeededUl: number;
		plannedSeconds: { ot2: number; arm: number };
		steps: { ot2: number; arm: number };
	};
}

export interface CheckIssue {
	rule: string; // e.g. 'collision.arm-vs-stage'
	stepId: string | null;
	message: string; // short, plain English
}

// ── Runner ↔ BIMS wire types (spec §8) ───────────────────────────────────────

/**
 * 'abort' is BIMS's own (Recover, spec §14.19), never an operator control: the
 * run is already ended in BIMS and the runner stops with no motion, no Safe Stop.
 */
/** retryTip:<well> (2026-12-08): Try Again At, the pick-up missed; the well travels in the action text so the runner endpoints pass it through unchanged. */
export type RunnerControlAction = 'pause' | 'resume' | 'stop' | 'abort' | `retryTip:${string}`;

/** A tip rack well, A1 to H12. */
export const TIP_WELL_RE = /^[A-H](?:[1-9]|1[0-2])$/;

export type RunnerEventKind =
	| 'run_state' // detail.state: preflight|running|paused|stopping|completed|stopped|failed
	| 'step_start'
	| 'step_end'
	| 'robot_command' // one OT-2 command, detail.command = the robot's command object
	| 'arm_call' // one arm Pi call, detail {method, path, status, ms}
	| 'signal'
	| 'var' // detail {name, value}
	| 'cart' // detail {cart, barcode?, decision?, outcome?, reason?, basis?: CartDecisionBasis (Pre-fetched steps only)}
	| 'tips' // detail {used:[wellNames], nextTipIndex}
	| 'link' // detail {peer:'arm'|'bims'|'floor', up:boolean, rttMs?} ('floor': the lab floor helper, runner 0.6.0)
	| 'note'; // detail {text}; runner 0.6.0: a floor helper control adds detail.control {source:'local', seq, action, by:{username, _id?}, at?, state}

export interface RunnerEvent {
	/** 1, 2, 3 … per run, never reused; BIMS dedupes on (runId, seq). */
	seq: number;
	/** Runner clock, ISO. */
	at: string;
	track: TrackName | 'runner';
	stepId: string | null;
	kind: RunnerEventKind;
	ok: boolean;
	durationMs?: number;
	error?: string;
	detail?: Record<string, unknown>;
}
