/**
 * Step Program simulator (STEP-PROGRAM-1 §12): expands a program, for one
 * scenario, into the exact OT-2 robot commands and arm Pi calls the runner
 * will send, in order, per track. The cross-language contract: the Python
 * runner's tests replay the vectors in ../__vectors__ and must send the same.
 *
 * What is NOT here: the run setup of §7.1 (recording uploads, maintenance run,
 * labware, loadPipette/loadLabware), the arm-link watchdog, heartbeats, BIMS
 * calls (checkCart, events) and the bridge's /bridge/scan (an 'ot2-scanner'
 * scan sends no robot command and no arm call).
 *
 * Conventions the runner must follow to match a vector (see also geometry.ts):
 *  - ids: pipetteId 'pipette', labwareId 'tiprack' / 'tuberack' are placeholders
 *    for the ids the maintenance run returned.
 *  - playArm's POST /replay/start body.source is 'recording:<step.recording>',
 *    a placeholder for the path POST /recordings/restore returned at setup.
 *  - "poll until …" waits are ONE call in the vector: GET /sessions/active after
 *    a replay start, GET /conveyor/status after a conveyor pulse.
 *  - aspirate is the engine's own `aspirate` at the tube well location
 *    (top, z -below_rim), exactly what the protocol sends; the engine prepares
 *    the plunger itself (spec §14.2). Depths come from the tube ledger (§14.1).
 *  - park is a moveToWell to its ledger depth.
 *  - blowOut sends nothing when the tip holds nothing (the .py's `if holding`, §14.5);
 *    it goes to its origin / offset (omitted = the tube top). The Safe Stop's
 *    well 'held' is the tube the tip last aspirated from (else setup.tubeModel.well).
 *  - dropTip: moveToAddressableAreaForDropTip with the params the recordings
 *    show (§14.3), then dropTipInPlace with homeAfter false (no plunger home;
 *    the engine's aspirate prepares the plunger). touchTip: step radius / speed, else radius 1, speed 60 (§14.4).
 *  - a Safe Travel lift (toZ) sends moveToCoordinates (current x/y, toZ,
 *    forceDirect) — nothing when the tip is already at or above toZ, and the
 *    full Z home when the position is unknown.
 *  - a run failure (probe rejected twice, wax tube too low, a live guard, a
 *    waitFor timeout) ends both tracks and appends program.safeStop from the
 *    live state, with blowOut skipped unless a tip holds wax and dropTip
 *    skipped without a tip.
 * Numbers are sent unrounded, computed in the same order as the .py.
 */
import { HELD_WELL, type Point3, type Step, type StepProgram, type TrackName } from '../types';
import { aspirateBelowRim, ledgerAfter, ledgerSource, parkBelowRim, startLedger, tubeModelFor, TubeModelError, type TubeLedger } from '../tube-model';
import {
	guardedZoneAt,
	LABWARE_ID,
	OT2_HOME_XY,
	OT2_TRASH_POINT,
	PIPETTE_ID,
	distXY,
	dist3,
	tipWells,
	topZ,
	wellPoint
} from './geometry';
import { noTipHoverOps, probeOnce, rejectedTwiceMessage, type ProbeOp } from './probe';

export interface SimScenario {
	/** Per cart (1-based): what checkCart answers. */
	decisions: Record<number, 'fill' | 'skip'>;
	/** Per cart: what scanBarcode reads. */
	barcodes?: Record<number, string>;
	/** The calibrator baseline read ('C'): x:y. */
	baseline: { x: number; y: number };
	/** Per probe, in order: after how many 0.1 mm steps the X / Y limit switch answers (null = never → not reached). */
	probes: { xSteps: number | null; ySteps: number | null }[];
	/** The robot tracker's next tip index on the robot before the run. */
	trackerTipIndex: number;
}

/** One robot command as the runner sends it: POST /maintenance_runs/{id}/commands {data:{commandType, params, intent:'setup'}}. */
export interface SimRobotCommand {
	commandType: string;
	params: Record<string, unknown>;
	/** The program step it came from. */
	stepId: string;
}

export interface SimArmCall {
	method: 'GET' | 'POST';
	path: string;
	body?: unknown;
	stepId: string;
}

export interface SimResult {
	ot2: SimRobotCommand[];
	arm: SimArmCall[];
	/** Interleaved timeline of signals and step boundaries (for BIMS's preview). */
	timeline: { track: 'ot2' | 'arm'; stepId: string; type: string; startS: number; endS: number }[];
	finalVars: Record<string, unknown>;
	error: string | null;
}

/** The simple speed model (seconds) the timeline and the checker's summary use. Not a promise of real timing. */
export const SIM_SPEED = {
	xyMmS: 400,
	zMmS: 125,
	commandOverheadS: 0.1,
	homeS: 6,
	pickUpTipS: 3,
	dropTipS: 3,
	blowOutS: 1,
	touchTipS: 2,
	scanS: 1,
	checkCartS: 0.5,
	/** Cart Check Pre-fetched: decided on the Pi, no BIMS round trip (spec §14.22). */
	prefetchedCheckCartS: 0,
	armOverheadS: 1,
	conveyorOverheadS: 0.2,
	fireOverheadS: 0.1
} as const;

/** Nominal scenario for previews and the checker's summary: every cart filled, every probe OK. */
export function nominalScenario(program: StepProgram): SimScenario {
	const decisions: Record<number, 'fill' | 'skip'> = {};
	for (let i = 1; i <= program.meta.carts; i++) decisions[i] = 'fill';
	// One outcome per probe step (a reagent run probes four tips a cart), at least 8 as before.
	let probeSteps = 0;
	const count = (steps: Step[]) => {
		for (const s of steps) {
			if (s.type === 'probeTip') probeSteps += 1;
			if (s.type === 'ifDecision') {
				count(s.fill ?? []);
				count(s.skip ?? []);
			}
		}
	};
	count(program.tracks?.ot2 ?? []);
	return {
		decisions,
		baseline: { x: 2.0, y: 2.0 },
		probes: Array.from({ length: Math.max(8, probeSteps) }, () => ({ xSteps: 20, ySteps: 20 })),
		trackerTipIndex: 0
	};
}

class SimFailure extends Error {
	constructor(
		message: string,
		/** true = a run failure the runner meets with Safe Stop; false = the program or scenario cannot be simulated. */
		public safeStop: boolean
	) {
		super(message);
	}
}

interface Ot2State {
	pos: Point3 | null;
	/** 'top' after a Z home, 'safe' after a Safe Travel lift, false otherwise. */
	lifted: 'top' | 'safe' | false;
	tip: boolean;
	tipIndex: number;
	holding: number;
	sourceVolume: number;
	ledger: TubeLedger;
	/** The tube the tip last aspirated from (the Safe Stop's 'held'). */
	heldWell: string | null;
	adjust: { x: number; y: number } | null;
	baselineRead: boolean;
	baseline: { x: number; y: number };
	probeIdx: number;
	/** The current OT-2 step's start point and end time, for the live collision guard. */
	busyFrom: Point3 | null;
	busyUntil: number;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const zero = () => ({ x: 0, y: 0, z: 0 });

function liftAxis(program: StepProgram): 'rightZ' | 'leftZ' {
	return program.setup.pipette.mount === 'left' ? 'leftZ' : 'rightZ';
}

/** Rack start index (spec §7.5, the .py's tracker rules). */
export function startTipIndex(program: StepProgram, trackerTipIndex: number): number {
	const n = program.setup.tipsInRack;
	let idx = trackerTipIndex >= 0 && trackerTipIndex < n ? trackerTipIndex : 0;
	const first = program.setup.firstTipIndex;
	if (program.setup.tiprackRefilled) idx = 0;
	else if (first >= 0 && first < n && program.setup.tipIndexExact) idx = first;
	else if (first >= 0 && first < n && first > idx) idx = first;
	return idx;
}

export function simulate(program: StepProgram, scenario: SimScenario): SimResult {
	const ot2: SimRobotCommand[] = [];
	const arm: SimArmCall[] = [];
	const timeline: SimResult['timeline'] = [];
	const vars: Record<string, unknown> = {};
	const signals = new Map<string, number>();
	const wells = tipWells(program);
	const TOP = topZ(program);
	const firstTube = program.setup.tubeModel?.well ?? '';

	const st: Ot2State = {
		pos: null,
		lifted: false,
		tip: false,
		tipIndex: startTipIndex(program, scenario.trackerTipIndex),
		holding: 0,
		sourceVolume: program.setup.sourceVolume,
		ledger: startLedger(program.setup),
		heldWell: null,
		adjust: null,
		baselineRead: false,
		baseline: { x: 0, y: 0 },
		probeIdx: 0,
		busyFrom: null,
		busyUntil: 0
	};
	vars.sourceVolume = st.sourceVolume;
	vars.holding = st.holding;
	vars.tipIndex = st.tipIndex;

	const cmd = (stepId: string, commandType: string, params: Record<string, unknown>) => ot2.push({ commandType, params, stepId });
	const call = (stepId: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
		arm.push(body === undefined ? { method, path, stepId } : { method, path, body, stepId });

	// ── motion helpers (update st, return seconds) ──────────────────────────
	function setPos(p: Point3) {
		st.pos = p;
		st.lifted = p.z >= program.liftedZ ? 'top' : false;
	}
	function plannedTime(to: Point3): number {
		if (!st.pos) return SIM_SPEED.commandOverheadS + Math.abs(TOP - to.z) / SIM_SPEED.zMmS;
		const travel = st.lifted ? st.pos.z : Math.max(st.pos.z, to.z);
		return (
			SIM_SPEED.commandOverheadS +
			distXY(st.pos, to) / SIM_SPEED.xyMmS +
			(Math.abs(travel - st.pos.z) + Math.abs(travel - to.z)) / SIM_SPEED.zMmS
		);
	}
	function directTime(to: Point3, speed?: number): number {
		if (!st.pos) return SIM_SPEED.commandOverheadS;
		return SIM_SPEED.commandOverheadS + dist3(st.pos, to) / (speed ?? SIM_SPEED.xyMmS);
	}
	function doLift(stepId: string): number {
		cmd(stepId, 'home', { axes: [liftAxis(program)] });
		const t = SIM_SPEED.commandOverheadS + (st.pos ? Math.max(0, TOP - st.pos.z) / SIM_SPEED.zMmS : 0);
		if (st.pos) st.pos = { x: st.pos.x, y: st.pos.y, z: TOP };
		st.lifted = 'top';
		return t;
	}
	function doMoveCoords(stepId: string, to: Point3, forceDirect: boolean, speed?: number): number {
		const params: Record<string, unknown> = { pipetteId: PIPETTE_ID, coordinates: { x: to.x, y: to.y, z: to.z }, forceDirect };
		if (speed !== undefined) params.speed = speed;
		cmd(stepId, 'moveToCoordinates', params);
		const t = forceDirect ? directTime(to, speed) : plannedTime(to);
		setPos(to);
		return t;
	}
	function wellOr(role: 'tiprack' | 'tuberack', well: string, origin: 'top' | 'bottom', offset: Point3): Point3 {
		const p = wellPoint(program, role, well, origin, offset);
		if (!p) throw new SimFailure(`Unknown well ${role} ${well}`, false);
		return p;
	}
	function doMoveToWell(stepId: string, role: 'tiprack' | 'tuberack', well: string, origin: 'top' | 'bottom', offset: Point3, speed?: number): number {
		const params: Record<string, unknown> = {
			pipetteId: PIPETTE_ID,
			labwareId: LABWARE_ID[role],
			wellName: well,
			wellLocation: { origin, offset: { x: offset.x, y: offset.y, z: offset.z } },
			forceDirect: false
		};
		if (speed !== undefined) params.speed = speed;
		cmd(stepId, 'moveToWell', params);
		const to = wellOr(role, well, origin, offset);
		const t = plannedTime(to);
		setPos(to);
		return t;
	}
	function doDropTip(stepId: string): number {
		cmd(stepId, 'moveToAddressableAreaForDropTip', {
			pipetteId: PIPETTE_ID,
			addressableAreaName: 'fixedTrash',
			offset: zero(),
			forceDirect: false,
			alternateDropLocation: true,
			ignoreTipConfiguration: true
		});
		cmd(stepId, 'dropTipInPlace', { pipetteId: PIPETTE_ID, homeAfter: false });
		const t = plannedTime(OT2_TRASH_POINT) + SIM_SPEED.dropTipS;
		setPos({ ...OT2_TRASH_POINT });
		st.tip = false;
		st.holding = 0;
		st.ledger = { sources: st.ledger.sources, holding: 0 };
		syncLiquidVars();
		return t;
	}
	function doPickUp(stepId: string, well: string): number {
		if (st.tip) throw new SimFailure('Tip Already On', true);
		let name = well;
		if (well === 'next') {
			if (st.tipIndex >= program.setup.tipsInRack) st.tipIndex = 0; // "Tiprack Empty" pause; Resume continues from A1
			name = wells[st.tipIndex];
			if (!name) throw new SimFailure('Tip rack has no wells', false);
			st.tipIndex += 1;
		} else {
			const i = wells.indexOf(well);
			if (i >= 0) st.tipIndex = i + 1;
		}
		cmd(stepId, 'pickUpTip', {
			pipetteId: PIPETTE_ID,
			labwareId: LABWARE_ID.tiprack,
			wellName: name,
			wellLocation: { origin: 'top', offset: zero() }
		});
		const to = wellOr('tiprack', name, 'top', zero());
		const t = plannedTime(to) + SIM_SPEED.pickUpTipS;
		setPos(to);
		st.tip = true;
		vars.tipIndex = st.tipIndex;
		return t;
	}
	function runProbeOps(stepId: string, ops: ProbeOp[]): number {
		let t = 0;
		for (const op of ops) t += op.kind === 'lift' ? doLift(stepId) : doMoveCoords(stepId, op.to, op.forceDirect, op.speed);
		return t;
	}
	function tubeWell(well: string): string {
		return well === HELD_WELL ? (st.heldWell ?? firstTube) : well;
	}
	function modelOf(well: string) {
		const m = tubeModelFor(program.setup, well);
		if (!m) throw new SimFailure(`No tube model for ${well}`, false);
		return m;
	}
	function needTip(what: string) {
		if (!st.tip) throw new SimFailure(`No Tip For ${what}`, true);
	}
	function syncLiquidVars() {
		vars.sourceVolume = st.sourceVolume;
		vars.holding = st.holding;
	}

	/** The probe (spec §6.4), every branch of the .py kept. */
	function doProbe(stepId: string, step: Extract<Step, { type: 'probeTip' }>): number {
		if (!step.enabled) {
			st.adjust = { x: 0, y: 0 };
			vars.adjust = { ...st.adjust };
			return 0;
		}
		needTip('Probe');
		if (!st.baselineRead) {
			st.baseline = { x: scenario.baseline.x, y: scenario.baseline.y };
			st.baselineRead = true;
		}
		let t = 0;
		const once = () => {
			const outcome = scenario.probes[st.probeIdx];
			if (!outcome) throw new SimFailure(`Scenario has no outcome for probe ${st.probeIdx + 1}`, false);
			st.probeIdx += 1;
			const r = probeOnce(step.calibrator, step.maxAdjust, st.baseline, outcome, step.geometry);
			t += runProbeOps(stepId, r.ops);
			return r;
		};
		const attemptSeries = () => {
			let r = once();
			while (!r.ok && r.why.includes('not reached')) {
				// "No Tip Detected": hover, pause; Resume re-probes the tip pushed on by hand.
				t += runProbeOps(stepId, noTipHoverOps(step.calibrator));
				r = once();
			}
			return r;
		};
		let r = attemptSeries();
		if (!r.ok) {
			if (!step.retryWithFreshTip) throw new SimFailure(`Tip calibration REJECTED (${r.why}).`, true);
			if (st.tip) {
				t += doLift(stepId);
				t += doDropTip(stepId);
			}
			t += doLift(stepId);
			t += doPickUp(stepId, 'next');
			r = attemptSeries();
			if (!r.ok) throw new SimFailure(rejectedTwiceMessage(r.why), true);
		}
		st.adjust = { x: r.adj.x, y: r.adj.y };
		vars.adjust = { ...st.adjust };
		return t;
	}

	// ── one OT-2 step ────────────────────────────────────────────────────────
	function execOt2(step: Step, safeStopMode = false): number {
		const id = step.id;
		switch (step.type) {
			case 'home': {
				cmd(id, 'home', {});
				st.pos = { x: OT2_HOME_XY.x, y: OT2_HOME_XY.y, z: TOP };
				st.lifted = 'top';
				return SIM_SPEED.homeS;
			}
			case 'lift': {
				if (step.toZ === undefined || !st.pos) return doLift(id);
				if (st.pos.z >= step.toZ) {
					st.lifted = st.lifted || 'safe';
					return 0;
				}
				cmd(id, 'moveToCoordinates', { pipetteId: PIPETTE_ID, coordinates: { x: st.pos.x, y: st.pos.y, z: step.toZ }, forceDirect: true });
				const t = SIM_SPEED.commandOverheadS + (step.toZ - st.pos.z) / SIM_SPEED.zMmS;
				st.pos = { x: st.pos.x, y: st.pos.y, z: step.toZ };
				st.lifted = step.toZ >= program.liftedZ ? 'top' : 'safe';
				return t;
			}
			case 'park': {
				let below: number;
				try {
					below = parkBelowRim(modelOf(step.well), ledgerSource(st.ledger, step.well), st.ledger.holding, step.remainder).belowRim;
				} catch (e) {
					throw new SimFailure(e instanceof TubeModelError ? e.message : String(e), true);
				}
				return doMoveToWell(id, 'tuberack', step.well, 'top', { x: 0, y: 0, z: -below });
			}
			case 'move': {
				let to = step.to;
				if (step.applyAdjust) {
					if (!st.adjust) throw new SimFailure(`Adjust not set before ${id}`, false);
					to = { x: step.to.x + st.adjust.x, y: step.to.y + st.adjust.y, z: step.to.z };
				}
				return doMoveCoords(id, to, step.direct, step.speed);
			}
			case 'moveToWell':
				return doMoveToWell(id, step.labware, step.labware === 'tuberack' ? tubeWell(step.well) : step.well, step.origin, step.offset, step.speed);
			case 'pickUpTip':
				return doPickUp(id, step.well);
			case 'dropTip':
				if (!st.tip && !safeStopMode) throw new SimFailure('No Tip To Drop', true);
				return doDropTip(id);
			case 'aspirate': {
				needTip('Aspirate');
				let below: number | null;
				try {
					below = aspirateBelowRim(modelOf(step.well), st.ledger, step.depth, step.volume);
				} catch (e) {
					throw new SimFailure(e instanceof TubeModelError ? e.message : String(e), true);
				}
				if (below === null) throw new SimFailure('Wax Tube Too Low', true);
				if (st.holding + step.volume > Math.min(program.setup.maxPerAspiration, program.setup.tipCapacity) + 1e-9) {
					throw new SimFailure('Tip Would Overfill', true);
				}
				// The engine's own aspirate at the well location (spec §14.2): it moves there and prepares the plunger itself.
				cmd(id, 'aspirate', {
					pipetteId: PIPETTE_ID,
					labwareId: LABWARE_ID.tuberack,
					wellName: step.well,
					wellLocation: { origin: 'top', offset: { x: 0, y: 0, z: -below } },
					volume: step.volume,
					flowRate: step.flowRate
				});
				const to = wellOr('tuberack', step.well, 'top', { x: 0, y: 0, z: -below });
				const t = plannedTime(to) + step.volume / step.flowRate;
				setPos(to);
				st.holding += step.volume;
				st.sourceVolume -= step.volume;
				st.ledger = ledgerAfter(step, st.ledger, firstTube);
				st.heldWell = step.well;
				syncLiquidVars();
				return t;
			}
			case 'dispense': {
				needTip('Dispense');
				if (step.volume > st.holding + 1e-9) throw new SimFailure('Dispense More Than Held', true);
				cmd(id, 'dispenseInPlace', { pipetteId: PIPETTE_ID, volume: step.volume, flowRate: step.flowRate });
				const t = SIM_SPEED.commandOverheadS + step.volume / step.flowRate;
				st.holding -= step.volume;
				st.ledger = ledgerAfter(step, st.ledger, firstTube);
				syncLiquidVars();
				return t;
			}
			case 'dispenseToWell': {
				needTip('Dispense');
				if (step.volume > st.holding + 1e-9) throw new SimFailure('Dispense More Than Held', true);
				cmd(id, 'dispense', {
					pipetteId: PIPETTE_ID,
					labwareId: LABWARE_ID.tuberack,
					wellName: step.well,
					wellLocation: { origin: 'top', offset: { x: step.offset.x, y: step.offset.y, z: step.offset.z } },
					volume: step.volume,
					flowRate: step.flowRate
				});
				const to = wellOr('tuberack', step.well, 'top', step.offset);
				const t = plannedTime(to) + step.volume / step.flowRate;
				setPos(to);
				st.holding -= step.volume;
				st.sourceVolume += step.volume;
				syncLiquidVars();
				return t;
			}
			case 'blowOut': {
				let t = 0;
				if (st.tip && st.holding > 1e-9) {
					const well = tubeWell(step.well);
					const origin = step.origin ?? 'top';
					const off = step.offset ? { x: step.offset.x, y: step.offset.y, z: step.offset.z } : zero();
					cmd(id, 'blowout', {
						pipetteId: PIPETTE_ID,
						labwareId: LABWARE_ID.tuberack,
						wellName: well,
						wellLocation: { origin, offset: off },
						flowRate: step.flowRate
					});
					const to = wellOr('tuberack', well, origin, off);
					t = plannedTime(to) + SIM_SPEED.blowOutS;
					setPos(to);
					st.sourceVolume += st.holding;
					st.holding = 0;
				}
				st.ledger = ledgerAfter(step, st.ledger, firstTube);
				syncLiquidVars();
				return t;
			}
			case 'touchTip': {
				needTip('Touch Tip');
				cmd(id, 'touchTip', {
					pipetteId: PIPETTE_ID,
					labwareId: LABWARE_ID[step.labware],
					wellName: step.well,
					wellLocation: { origin: 'top', offset: { x: 0, y: 0, z: step.vOffset } },
					radius: step.radius ?? 1,
					speed: step.speed ?? 60
				});
				const to = wellOr(step.labware, step.well, 'top', { x: 0, y: 0, z: step.vOffset });
				const t = plannedTime(to) + SIM_SPEED.touchTipS;
				setPos(to);
				return t;
			}
			case 'probeTip':
				return doProbe(id, step);
			case 'scanBarcode': {
				if (step.source === 'arm-chute') call(id, 'POST', '/barcode/scan', { timeout_ms: step.timeoutMs });
				vars[`cart.${step.cart}.barcode`] = scenario.barcodes?.[step.cart] ?? '';
				return SIM_SPEED.scanS;
			}
			case 'checkCart': {
				const d = scenario.decisions[step.cart];
				if (d !== 'fill' && d !== 'skip') throw new SimFailure(`Scenario has no decision for cart ${step.cart}`, false);
				vars[`cart.${step.cart}.decision`] = d;
				return step.prefetch ? SIM_SPEED.prefetchedCheckCartS : SIM_SPEED.checkCartS;
			}
			case 'cartOutcome':
				st.ledger = ledgerAfter(step, st.ledger, firstTube);
				return 0;
			default:
				return execCommon(step, 'ot2');
		}
	}

	function execCommon(step: Step, track: TrackName): number {
		switch (step.type) {
			case 'delay':
				return step.seconds;
			case 'note':
			case 'pausePoint':
			case 'cartOutcome':
				return 0;
			default:
				throw new SimFailure(`${step.type} step ${step.id} is not allowed on the ${track === 'ot2' ? 'OT-2' : 'arm'} track`, false);
		}
	}

	function armBlocked(at: number): boolean {
		if (guardedZoneAt(program, st.pos)) return true;
		return at < st.busyUntil && !!guardedZoneAt(program, st.busyFrom);
	}

	function execArm(step: Step, at: number): number {
		const id = step.id;
		switch (step.type) {
			case 'playArm': {
				if (armBlocked(at)) throw new SimFailure('Arm Blocked: OT-2 In Stage Zone', true);
				call(id, 'GET', '/servos');
				if (step.hasFires) call(id, 'GET', '/gpio/status');
				call(id, 'POST', '/replay/start', {
					source: `recording:${step.recording}`,
					loops: 1,
					triggered_by: { _id: 'step-runner', username: 'Step Runner' },
					enforce_preflight: true,
					preflight_tolerance_steps: 50
				});
				call(id, 'GET', '/sessions/active');
				call(id, 'GET', '/servos');
				return step.durationS + SIM_SPEED.armOverheadS;
			}
			case 'fire':
				if (armBlocked(at)) throw new SimFailure('Arm Blocked: OT-2 In Stage Zone', true);
				call(id, 'POST', '/gpio/pulse', { pin: step.pin, ms: step.ms });
				return step.ms / 1000 + SIM_SPEED.fireOverheadS;
			case 'conveyor':
				if (armBlocked(at)) throw new SimFailure('Arm Blocked: OT-2 In Stage Zone', true);
				call(id, 'POST', '/conveyor/pulse', { ms: step.ms });
				call(id, 'GET', '/conveyor/status');
				return step.ms / 1000 + SIM_SPEED.conveyorOverheadS;
			default:
				return execCommon(step, 'arm');
		}
	}

	// ── the two tracks under happens-before ─────────────────────────────────
	interface Frame {
		steps: Step[];
		i: number;
	}
	interface Run {
		name: TrackName;
		stack: Frame[];
		clock: number;
	}
	const runs: Run[] = [
		{ name: 'ot2', stack: [{ steps: program.tracks.ot2, i: 0 }], clock: 0 },
		{ name: 'arm', stack: [{ steps: program.tracks.arm, i: 0 }], clock: 0 }
	];
	const peek = (r: Run): Step | null => {
		while (r.stack.length) {
			const f = r.stack[r.stack.length - 1];
			if (f.i < f.steps.length) return f.steps[f.i];
			r.stack.pop();
		}
		return null;
	};

	let error: string | null = null;
	let failure: SimFailure | null = null;
	let failAt = 0;

	try {
		for (;;) {
			const cands: { r: Run; s: Step; start: number }[] = [];
			const blocked: { r: Run; s: Step }[] = [];
			for (const r of runs) {
				const s = peek(r);
				if (!s) continue;
				if (s.type === 'waitFor') {
					const at = signals.get(s.name);
					if (at === undefined) {
						blocked.push({ r, s });
						continue;
					}
					cands.push({ r, s, start: Math.max(r.clock, at) });
				} else cands.push({ r, s, start: r.clock });
			}
			if (!cands.length) {
				if (!blocked.length) break;
				const timed = blocked.find((b) => b.s.type === 'waitFor' && b.s.timeoutS !== undefined);
				if (timed && timed.s.type === 'waitFor') {
					failAt = timed.r.clock + (timed.s.timeoutS ?? 0);
					throw new SimFailure(`Wait For ${timed.s.name} Timed Out`, true);
				}
				throw new SimFailure(`Deadlock: waiting for ${blocked.map((b) => (b.s.type === 'waitFor' ? b.s.name : b.s.id)).join(', ')}`, false);
			}
			cands.sort((a, b) => a.start - b.start || (a.r.name === 'ot2' ? -1 : 1));
			const { r, s, start } = cands[0];
			r.stack[r.stack.length - 1].i += 1;
			failAt = start;
			let dur = 0;
			if (s.type === 'waitFor') {
				if (s.timeoutS !== undefined && start - r.clock > s.timeoutS + 1e-9) {
					failAt = r.clock + s.timeoutS;
					throw new SimFailure(`Wait For ${s.name} Timed Out`, true);
				}
			} else if (s.type === 'signal') {
				signals.set(s.name, start);
			} else if (s.type === 'ifDecision') {
				const d = vars[`cart.${s.cart}.decision`];
				if (d !== 'fill' && d !== 'skip') throw new SimFailure(`Decision for cart ${s.cart} not set at ${s.id}`, false);
				r.stack.push({ steps: d === 'fill' ? s.fill : s.skip, i: 0 });
			} else if (r.name === 'ot2') {
				const from = st.pos ? { ...st.pos } : null;
				dur = execOt2(s);
				st.busyFrom = from;
				st.busyUntil = start + dur;
			} else {
				dur = execArm(s, start);
			}
			r.clock = start + dur;
			timeline.push({ track: r.name, stepId: s.id, type: s.type, startS: r3(start), endS: r3(start + dur) });
		}
	} catch (e) {
		if (e instanceof SimFailure) {
			failure = e;
			error = e.message;
		} else {
			error = e instanceof Error ? e.message : String(e);
		}
	}

	if (failure?.safeStop) {
		// Safe Stop from the live state (spec §7.3), the program's own safeStop steps.
		let clock = failAt;
		try {
			for (const s of program.safeStop) {
				if (s.type === 'blowOut' && !(st.tip && st.holding > 1e-9)) continue;
				if (s.type === 'dropTip' && !st.tip) continue;
				const dur = execOt2(s, true);
				timeline.push({ track: 'ot2', stepId: s.id, type: s.type, startS: r3(clock), endS: r3(clock + dur) });
				clock += dur;
			}
		} catch (e) {
			error = `${error}; Safe Stop failed: ${e instanceof Error ? e.message : String(e)}`;
		}
	}

	const finalVars: Record<string, unknown> = {};
	for (const k of Object.keys(vars).sort()) finalVars[k] = vars[k];
	return { ot2, arm, timeline, finalVars, error };
}
