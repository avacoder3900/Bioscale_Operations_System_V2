/**
 * compileArmReagentLine — the reagent fill (STEP-PROGRAM-1 §14.24). Mirrors
 * protocols/Reagent_Filling_GEN7_ArmStage.py function by function; the
 * comments name the .py function each block reproduces. Pure: no I/O, no
 * clock, no randomness (the compile time comes in through ctx).
 * Design and decisions: docs/agent/REAGENT-STEP-PROGRAM.md.
 *
 * OT-2 track (one run, N carts, four probed tips a cart):
 *   Start-Up   lift · pick up · probe · signal calibrated · park_for(1): lift · first tube top
 *   Cart i     wait onStage:i · lift · scan move · scan · check · signal decided:i ·
 *              ifDecision i { fill: fill_cart(): per reagent (a fresh probed tip after the first)
 *                                   dispense_reagent() … drop tip; signal filled:i after the last
 *                                   stage lift · next cart's tip probed · park_for(i+1, clear_of=i)
 *                             skip: park_for(i+1, clear_of=i) (the parked tip is kept) }
 *   Wind-Down  finish(): (the last cart's skip branch drops its tip) · home when finalHome · signal done
 * Arm track: ./arm-track.ts, the same plays and gates as wax.
 *
 * Decisions (coordinator answers, 2026-12-10, docs/agent/REAGENT-STEP-PROGRAM.md §6):
 *   - every reagent and the volume per well are the .py's defaults (all four, 19 µL);
 *   - Lift Mode Home only until the p300 tip-end height after a Z home is measured on B07;
 *   - one blow-out per trip (the .py's second blow-out on a one-trip reagent moves nothing);
 *   - the probe exits like wax (cal + 2, cal + 1) with no 20 mm rise; no calibration check;
 *   - filled:i after the last lift off the stage, before that reagent's blow-out;
 *   - the Safe Stop blows back into the tube the tip drew from ('held'), then drops the tip.
 */
import type { CompileOptions, LiftStep, Point3, ProbeGeometry, Step, StepProgram, TubeModel, ZoneBox } from '../types';
import { STEP_PROGRAM_SCHEMA } from '../types';
import { CART_CHECK_MAX_AGE_DEFAULT_S, CART_CHECK_MAX_AGE_MAX_S, CART_CHECK_MAX_AGE_MIN_S } from '../cart-check';
import { REAGENTS, REAGENT_WELL_NAMES, reagentStageTargets, type HoleOffsets, type StageHole } from '$lib/robot-arm/stage-geometry';
import { buildArmTrack, stampRecordings } from './arm-track';
import {
	ARM_LINK_LOST_MS,
	ARM_PI_URL,
	CHECK_CART_TIMEOUT_MS,
	DECK_BOUNDS,
	FIXED_TRASH_HEIGHT_MM,
	LIFTED_Z_MM,
	MIN_TAUGHT_MM,
	PREJUMP_MM,
	RTP_RANGES,
	SCAN_TIMEOUT_MS,
	SLOT_SIZE,
	TIPRACK_SLOT,
	TRASH_SLOT,
	TUBERACK_SLOT,
	ZONE_MARGIN_MM,
	slotOrigin
} from './constants';
import { labwareBox, tipLength, tipWells, wellDeckPoints } from './labware';
import type { CompileContext, ReagentCompileInputs } from './index';

// ── Flow rates (µL/s) ────────────────────────────────────────────────────────
//
// The .py never sets a flow rate: aspirate(), touch_tip() and blow_out() use
// the p300_single_gen2's defaults, and its dispenses pass rate=DISPENSE_RATE
// (0.325), which the API multiplies into the default dispense rate.
// The default: Opentrons shared-data/pipette/definitions/2/liquid/single_channel/
// p300/default/2_0.json, supportedTips t200 (and t300): defaultAspirateFlowRate,
// defaultDispenseFlowRate and defaultBlowOutFlowRate all {"default": 46.43,
// "valuesByApiLevel": {"2.0": 46.43, "2.6": 92.86}}. The .py is apiLevel 2.19,
// so 92.86 (checked 2026-12-10).

/** p300_single_gen2 default aspirate = dispense = blow-out flow rate at API 2.19. */
export const P300_FLOW_UL_S = 92.86;
/** DISPENSE_RATE: every dispense in the .py, into a well and the 0.25 µL drip-back. */
export const REAGENT_DISPENSE_RATE = 0.325;
/** dispense(…, rate=0.325): the API's default dispense rate × rate, computed the same way. */
export const REAGENT_DISPENSE_FLOW_UL_S = P300_FLOW_UL_S * REAGENT_DISPENSE_RATE;

// ── The .py's constants (Reagent_Filling_GEN7_ArmStage.py, lines 62–86) ──────

/** REAGENTS: (rtp, tube, column, label) in the typical procedure's fill order. */
export const REAGENT_ORDER = REAGENTS;
export const TUBE_RIM_HEIGHT_MM = 89.0;
export const TUBE_BOTTOM_HEIGHT_MM = 48.2;
export const REAGENT_ASPIRATE_COVER_MM = 2.0;
export const DISPOSAL_VOLUME_UL = 10.0;
export const REAGENT_ASPIRATE_REMAINDER_UL = 1.979;
export const REAGENT_MAX_PER_ASPIRATION_UL = 200.0;
export const REAGENT_TIP_CAPACITY_UL = 210.0;
export const REAGENT_DEAD_VOLUME_UL = 50.0;
export const BLOW_OUT_ABOVE_BOTTOM_MM = 2.4;
/** LOOKUP_TABLE: µL → liquid height above the tube's inner bottom, mm (clamped at both ends). */
export const REAGENT_TUBE_TABLE: [number, number][] = [
	[50, 0.01],
	[100, 0.02],
	[150, 0.03],
	[200, 1.27],
	[300, 2.41],
	[400, 4.6],
	[500, 5.8],
	[750, 9.71],
	[1000, 13.82],
	[1500, 22.03],
	[2000, 28.3],
	[2250, 31.76]
];
/** well_volume's default (fixed, answer 8). */
export const REAGENT_WELL_VOLUME_UL = 19.0;
/** touch_tip() with no arguments at API 2.19: v_offset -1.0, radius 1.0, speed 60 mm/s. */
export const REAGENT_TOUCH_TIP = { vOffset: -1.0, radius: 1.0, speed: 60 } as const;
/** dispense(0.25, source_well.top(), rate=DISPENSE_RATE) when the tip holds more than 0.25 µL. */
export const REAGENT_DRIP_UL = 0.25;
/** load_instrument('p300_single_gen2', mount='left'). */
export const REAGENT_PIPETTE = { name: 'p300_single_gen2', mount: 'left' } as const;
/** The .py's run-time parameter ranges where they differ from the wax .py's (dispense_depth -5..3, z_cal default 40.8). */
export const REAGENT_RTP_RANGES = { ...RTP_RANGES, dispenseDepth: [-5, 3], wellVolume: [1, 100] } as const;
/** The p300 tip's probe start points (_probe_once): X from (−1.4, −7.0), Y from (+8.829, −7.5); exit like wax (answer 14). */
export const REAGENT_PROBE_GEOMETRY: ProbeGeometry = {
	xStart: { dx: -1.4, dy: -7.0 },
	yStart: { dx: 8.829, dy: -7.5 },
	exit: { dx: 2, dy: 1 }
};
/** Delays (seconds): arrive()'s 0.3 and the 0.25 after each well. options.delays may override them. */
export const REAGENT_DELAY_DEFAULTS = { arriveSettle: 0.3, afterWell: 0.25 } as const;
export type ReagentDelayKey = keyof typeof REAGENT_DELAY_DEFAULTS;
/** Wax-only delay keys: accepted (the settings are shared by both fills) and not used. */
const WAX_ONLY_DELAYS = new Set(['afterAspirate', 'settle']);

// ── The .py's planning, ported ───────────────────────────────────────────────

/** plan_trips(): the well count of each trip (floor((200 − remainder) / volume) wells a trip). */
export function reagentTrips(nWells: number, wellVolume: number): number[] {
	const per = Math.floor((REAGENT_MAX_PER_ASPIRATION_UL - REAGENT_ASPIRATE_REMAINDER_UL) / wellVolume);
	if (per <= 0) throw new Error(`${wellVolume} µL Per Well Does Not Fit One Aspiration`);
	const out: number[] = [];
	for (let left = nWells; left > 0; left -= per) out.push(Math.min(per, left));
	return out;
}

/** n wells' aspirate: n × volume + DISPOSAL_VOLUME + ASPIRATE_REMAINDER, in the .py's order. */
export function reagentAspirateVolume(n: number, wellVolume: number): number {
	return n * wellVolume + DISPOSAL_VOLUME_UL + REAGENT_ASPIRATE_REMAINDER_UL;
}

/** The rows a run fills (channel_rows): every box off means all three. */
function channelRows(channels: { c: boolean; b: boolean; a: boolean }): string[] {
	const rows = (['X', 'W', 'V'] as const).filter((r) => !!channels[({ X: 'c', W: 'b', V: 'a' } as const)[r]]);
	return rows.length ? [...rows] : ['X', 'W', 'V'];
}

/** The tube model the .py's aspirate_depth_below_rim uses, for one tube. */
export function reagentTubeModel(well: string, minTipClearance: number): TubeModel {
	return {
		well,
		rimZ: TUBE_RIM_HEIGHT_MM,
		bottomZ: TUBE_BOTTOM_HEIGHT_MM,
		table: REAGENT_TUBE_TABLE.map(([v, h]) => [v, h] as [number, number]),
		coverMm: REAGENT_ASPIRATE_COVER_MM,
		maxDepthBelowRim: TUBE_RIM_HEIGHT_MM - TUBE_BOTTOM_HEIGHT_MM,
		minTipClearance,
		deadVolume: REAGENT_DEAD_VOLUME_UL,
		lookup: 'clamped'
	};
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

function finite(n: unknown, what: string): number {
	const v = Number(n);
	if (!Number.isFinite(v)) throw new Error(`${what} Is Not A Number`);
	return v;
}

function inRange(v: number, [min, max]: readonly [number, number], what: string): void {
	if (!(v >= min - 1e-9 && v <= max + 1e-9)) throw new Error(`${what} Must Be ${min} To ${max}`);
}

function pt(p: Partial<Point3> | null | undefined): Point3 {
	return { x: Number(p?.x) || 0, y: Number(p?.y) || 0, z: Number(p?.z) || 0 };
}

function animRef(a: { kind: 'move_set' | 'sequence'; id: string; name: string }) {
	return { kind: a.kind, id: a.id, name: a.name };
}

export function resolveReagentDelays(over: Record<string, number> | undefined): Record<ReagentDelayKey, number> {
	const out: Record<ReagentDelayKey, number> = { ...REAGENT_DELAY_DEFAULTS };
	for (const [k, v] of Object.entries(over ?? {})) {
		if (WAX_ONLY_DELAYS.has(k)) continue;
		if (!(k in REAGENT_DELAY_DEFAULTS)) throw new Error(`Unknown Delay ${k}`);
		const s = Number(v);
		if (!Number.isFinite(s) || s < 0) throw new Error(`Delay ${k} Must Be 0 Or More`);
		out[k as ReagentDelayKey] = s;
	}
	return out;
}

/** The options recorded in meta.inputs: the reagent fill's own (the wax-only ones left out). */
function reagentMetaOptions(options: CompileOptions): CompileOptions {
	const { rowsPerTrip: _r, touchTipSpeed: _s, touchTipRadius: _t, safeTravelZ: _z, ...rest } = options;
	if (rest.cartCheck !== 'prefetched') {
		delete rest.cartCheck;
		delete rest.cartCheckMaxAgeS;
	}
	return rest;
}

/** The refusal while the p300 tip height after a Z home is unmeasured (answer 3). */
export const REAGENT_LIFT_MODE_REFUSAL = 'Reagent Runs Lift To Z Home Until The p300 Tip Height Is Measured';

export function compileReagentImpl(inputs: ReagentCompileInputs, options: CompileOptions, ctx: CompileContext, compilerVersion: string): StepProgram {
	// ── Inputs, checked the way the .py refuses them ─────────────────────────
	const carts = Number(options.carts);
	if (!Number.isInteger(carts) || carts < 1 || carts > 24) throw new Error('Carts Must Be 1 To 24');
	if (options.fluid !== 'reagent') throw new Error('Fluid Must Be Reagent');
	if (options.liftMode !== 'home') throw new Error(REAGENT_LIFT_MODE_REFUSAL);
	if (options.scanSource !== 'ot2-scanner' && options.scanSource !== 'arm-chute') throw new Error('Unknown Scan Source');
	const delays = resolveReagentDelays(options.delays);
	if (options.cartCheck != null && options.cartCheck !== 'live' && options.cartCheck !== 'prefetched') throw new Error('Cart Check Must Be Live Or Pre-fetched');
	let prefetch: { maxAgeS: number } | null = null;
	if (options.cartCheck === 'prefetched') {
		const n = options.cartCheckMaxAgeS == null ? CART_CHECK_MAX_AGE_DEFAULT_S : Number(options.cartCheckMaxAgeS);
		if (!Number.isInteger(n) || n < CART_CHECK_MAX_AGE_MIN_S || n > CART_CHECK_MAX_AGE_MAX_S) {
			throw new Error(`Snapshot Max Age Must Be ${CART_CHECK_MAX_AGE_MIN_S} To ${CART_CHECK_MAX_AGE_MAX_S} s`);
		}
		prefetch = { maxAgeS: n };
	}
	const fail = inputs.arm?.fail;
	if (!fail) throw new Error('Fail Animation Required');

	const cart = {
		x: finite(inputs.cart.x, 'Cart X'),
		y: finite(inputs.cart.y, 'Cart Y'),
		z: finite(inputs.cart.z, 'Cart Z'),
		rotationDeg: Number(inputs.cart.rotationDeg) || 0,
		holeOffsets: inputs.cart.holeOffsets ?? []
	};
	// The .py refuses an arm cart location of 0 ("never taught") before any motion.
	if (cart.x < MIN_TAUGHT_MM || cart.y < MIN_TAUGHT_MM || cart.z < MIN_TAUGHT_MM) throw new Error('Reagent Cart Location Not Taught');
	const scan = { x: finite(inputs.scan.x, 'Scan X'), y: finite(inputs.scan.y, 'Scan Y'), z: finite(inputs.scan.z, 'Scan Z') };
	if (scan.x < MIN_TAUGHT_MM || scan.y < MIN_TAUGHT_MM || scan.z < MIN_TAUGHT_MM) throw new Error('Scan Position Not Taught');
	const dispenseDepth = finite(inputs.dispenseDepth, 'Dispense Depth');
	const wellVolume = REAGENT_WELL_VOLUME_UL;
	const cal = {
		x: finite(inputs.calibrator.x, 'Calibrator X'),
		y: finite(inputs.calibrator.y, 'Calibrator Y'),
		z: finite(inputs.calibrator.zCal, 'Calibrator Z'),
		maxAdjust: finite(inputs.calibrator.maxTipAdjust, 'Max Tip Adjust'),
		minTipClearance: finite(inputs.calibrator.minTipClearance, 'Min Tip Clearance')
	};
	const tipOffset = pt(inputs.tiprack.offset);
	const tubeOffset = pt(inputs.tuberack.offset);

	const R = REAGENT_RTP_RANGES;
	inRange(cart.x, R.cartXY, 'Cart X');
	inRange(cart.y, R.cartXY, 'Cart Y');
	inRange(cart.z, R.cartZ, 'Cart Z');
	inRange(cart.rotationDeg, R.rotationDeg, 'Cart Rotation');
	inRange(scan.x, R.scanXY, 'Scan X');
	inRange(scan.y, R.scanXY, 'Scan Y');
	inRange(scan.z, R.scanZ, 'Scan Z');
	cart.holeOffsets.forEach((o, i) => {
		if (!o) return;
		for (const axis of ['dx', 'dy', 'dz'] as const) inRange(finite(o[axis] ?? 0, `Well ${i + 1} ${axis}`), R.holeOffset, `Well ${i + 1} ${axis}`);
	});
	inRange(dispenseDepth, R.dispenseDepth, 'Dispense Depth');
	inRange(cal.x, R.calXY, 'Calibrator X');
	inRange(cal.y, R.calXY, 'Calibrator Y');
	inRange(cal.z, R.calZ, 'Calibrator Z');
	inRange(cal.maxAdjust, R.maxTipAdjust, 'Max Tip Adjust');
	inRange(cal.minTipClearance, R.minTipClearance, 'Min Tip Clearance');
	for (const [what, o] of [['Tip Rack Offset', tipOffset], ['Tube Rack Offset', tubeOffset]] as const) {
		for (const axis of ['x', 'y', 'z'] as const) inRange(o[axis], R.rackOffset, `${what} ${axis.toUpperCase()}`);
	}

	// stage_targets → the wells this run fills (channel rows), wells_for per reagent column.
	const offsets: HoleOffsets = {};
	cart.holeOffsets.forEach((o, i) => {
		if (o && REAGENT_WELL_NAMES[i]) offsets[REAGENT_WELL_NAMES[i]] = { dx: Number(o.dx) || 0, dy: Number(o.dy) || 0, dz: Number(o.dz) || 0 };
	});
	const rows = channelRows(inputs.channels);
	const targets = reagentStageTargets(cart.x, cart.y, cart.z, cart.rotationDeg, offsets).filter((t) => rows.includes(t.name.replace(/\d+$/, '')));
	const columnOf = (name: string) => name.replace(/^[A-Z]+/, '');
	const rowOf = (name: string) => name.replace(/\d+$/, '');
	const reagents = REAGENT_ORDER.map((r) => ({ ...r, wells: targets.filter((t) => columnOf(t.name) === r.col) })).filter((r) => r.wells.length);
	if (!reagents.length) throw new Error('No Reagent Wells To Fill');
	const sourceVolumes: Record<string, number> = {};
	for (const r of reagents) sourceVolumes[r.tube] = REAGENT_DEAD_VOLUME_UL + carts * wellVolume * r.wells.length;
	const tubeModels = reagents.map((r) => reagentTubeModel(r.tube, cal.minTipClearance));
	const firstTube = reagents[0].tube;

	// Labware as the robot resolves it.
	const tipLen = tipLength(inputs.tiprack.definition);
	const wells = tipWells(inputs.tiprack.definition);
	for (const r of reagents) wellDeckPoints(inputs.tuberack.definition, TUBERACK_SLOT, tubeOffset, r.tube); // refuses a rack without the tube
	const firstTip = Math.max(0, Math.trunc(Number(inputs.tip.firstTipIndex) || 0));
	if (!inputs.tip.refilled && firstTip >= wells.length) throw new Error('Tip Rack Empty: Refill It');
	// go_to_scan_position: the scan was taught with NO tip (nozzle height); move_to places the tip end.
	const scanTarget: Point3 = { x: scan.x, y: scan.y, z: Math.max(MIN_TAUGHT_MM, scan.z - tipLen) };

	// ── Step builders ────────────────────────────────────────────────────────
	const ids = new Set<string>();
	const id = (s: string) => {
		if (ids.has(s)) throw new Error(`Duplicate Step Id ${s}`);
		ids.add(s);
		return s;
	};
	// Lift Mode Home only (answer 3): every lift is the full Z-only home, the .py's lift().
	const lift = (sid: string, group: string, label = 'Lift'): LiftStep => ({ id: id(sid), type: 'lift', label, group });
	const delay = (sid: string, key: ReagentDelayKey, group: string, label: string): Step => ({ id: id(sid), type: 'delay', label, group, seconds: delays[key] });
	const signal = (sid: string, name: string, group: string, label: string): Step => ({ id: id(sid), type: 'signal', label, group, name });
	const waitFor = (sid: string, name: string, group: string, label: string): Step => ({ id: id(sid), type: 'waitFor', label, group, name });
	const tubeTop = (sid: string, group: string, well = firstTube, label = 'Move To Tube Top'): Step => ({
		id: id(sid),
		type: 'moveToWell',
		label,
		group,
		labware: 'tuberack',
		well,
		origin: 'top',
		offset: { x: 0, y: 0, z: 0 }
	});
	const pickAndProbe = (prefix: string, group: string): Step[] => [
		// pick_up_and_calibrate_tip(): lift → pick up → _probe_once (its own lift first).
		lift(`${prefix}.lift`, group),
		{ id: id(`${prefix}.pick`), type: 'pickUpTip', label: 'Pick Up Tip', group, well: 'next' },
		{
			id: id(`${prefix}.probe`),
			type: 'probeTip',
			label: 'Probe Tip',
			group,
			calibrator: { x: cal.x, y: cal.y, z: cal.z },
			maxAdjust: cal.maxAdjust,
			retryWithFreshTip: true,
			enabled: !!inputs.useTipCalibration,
			geometry: { xStart: { ...REAGENT_PROBE_GEOMETRY.xStart }, yStart: { ...REAGENT_PROBE_GEOMETRY.yStart }, exit: { ...REAGENT_PROBE_GEOMETRY.exit } }
		}
	];
	/** park_for(cart, clear_of): lift, the first tube's top, say the stage is clear. */
	const parkFor = (prefix: string, group: string, clearOf: number | null): Step[] => [
		lift(`${prefix}.lift`, group),
		tubeTop(`${prefix}.tube`, group),
		...(clearOf !== null ? [signal(`${prefix}.clear`, `clear:${clearOf}`, group, `Signal Clear ${clearOf}`)] : [])
	];
	const blowOut = (sid: string, group: string, well: string): Step => ({
		id: id(sid),
		type: 'blowOut',
		label: 'Blow Out',
		group,
		labware: 'tuberack',
		well,
		flowRate: P300_FLOW_UL_S,
		draw: true,
		origin: 'bottom',
		offset: { x: 0, y: 0, z: BLOW_OUT_ABOVE_BOTTOM_MM }
	});

	/**
	 * dispense_reagent(): per trip lift · aspirate below the liquid · touch_tip() ·
	 * drip 0.25 µL back at the top · each well (arrive or hop, down, dispense, up,
	 * 0.25 s) · leave (lift) · blow out 2.4 mm off the tube bottom.
	 * `filledAfter`: this is the cart's last reagent — 'filled:i' follows its last leave.
	 */
	const dispenseReagent = (prefix: string, r: (typeof reagents)[number], cartNo: number, group: string, filledAfter: boolean): Step[] => {
		const out: Step[] = [];
		const trips = reagentTrips(r.wells.length, wellVolume);
		let wi = 0;
		trips.forEach((n, ti) => {
			const tp = `${prefix}.t${ti + 1}`;
			const batch: StageHole[] = r.wells.slice(wi, wi + n);
			const volume = reagentAspirateVolume(n, wellVolume);
			out.push(lift(`${tp}.lift`, group));
			out.push({ id: id(`${tp}.aspirate`), type: 'aspirate', label: `Aspirate ${r.label}`, group, volume, flowRate: P300_FLOW_UL_S, well: r.tube, depth: 'tubeModel', draw: true });
			out.push({ id: id(`${tp}.touch`), type: 'touchTip', label: 'Touch Tip', group, labware: 'tuberack', well: r.tube, vOffset: REAGENT_TOUCH_TIP.vOffset, speed: REAGENT_TOUCH_TIP.speed, radius: REAGENT_TOUCH_TIP.radius });
			// `if pipette.current_volume > 0.25`: always, every aspirate is at least the disposal volume.
			out.push({
				id: id(`${tp}.drip`),
				type: 'dispenseToWell',
				label: 'Drip Back',
				group,
				volume: REAGENT_DRIP_UL,
				flowRate: REAGENT_DISPENSE_FLOW_UL_S,
				labware: 'tuberack',
				well: r.tube,
				origin: 'top',
				offset: { x: 0, y: 0, z: 0 },
				draw: true
			});
			batch.forEach((t, idx) => {
				const hp = `${tp}.${t.name}`;
				const crossesRow = idx > 0 && rowOf(t.name) !== rowOf(batch[idx - 1].name);
				const over: Point3 = { x: t.x, y: t.y, z: t.z + PREJUMP_MM };
				if (idx === 0 || crossesRow) {
					// arrive(): lift, one planned move to the pre-jump height (adjust applied), 0.3 s.
					out.push(lift(`${hp}.lift`, group));
					out.push({ id: id(`${hp}.arrive`), type: 'move', label: `Arrive Over ${t.name}`, group, to: over, applyAdjust: true, direct: false, zone: 'stage' });
					out.push(delay(`${hp}.delay-arriveSettle`, 'arriveSettle', group, 'Arrive Settle'));
				} else {
					out.push({ id: id(`${hp}.hop`), type: 'move', label: `Hop To ${t.name}`, group, to: over, applyAdjust: true, direct: true, zone: 'stage' });
				}
				// well_z_depth = -dispense_depth + z_offset (z_offset = the BIMS global offset, 0 on every BIMS run).
				out.push({ id: id(`${hp}.down`), type: 'move', label: `Lower Into ${t.name}`, group, to: { x: t.x, y: t.y, z: t.z + -dispenseDepth }, applyAdjust: true, direct: true, zone: 'stage' });
				out.push({ id: id(`${hp}.dispense`), type: 'dispense', label: `Dispense ${t.name}`, group, volume: wellVolume, flowRate: REAGENT_DISPENSE_FLOW_UL_S, draw: true, hole: t.name, cart: cartNo, source: r.tube });
				out.push({ id: id(`${hp}.up`), type: 'move', label: `Rise Over ${t.name}`, group, to: over, applyAdjust: true, direct: true, zone: 'stage' });
				out.push(delay(`${hp}.delay-afterWell`, 'afterWell', group, 'After Well'));
			});
			// leave(): straight up, all the way.
			out.push(lift(`${tp}.leave`, group));
			if (filledAfter && ti + 1 === trips.length) out.push(signal(`ot2.c${cartNo}.fill.filled`, `filled:${cartNo}`, group, `Signal Filled ${cartNo}`));
			// blow_out(source_well.bottom(2.4)): once per trip (answer 7).
			out.push(blowOut(`${tp}.blowout`, group, r.tube));
			wi += n;
		});
		return out;
	};

	/** fill_cart(): reagent by reagent, a fresh probed tip for each after the first; ends with no tip on. */
	const fillCart = (i: number, group: string): Step[] => {
		const out: Step[] = [];
		reagents.forEach((r, k) => {
			const rp = `ot2.c${i}.fill.${r.tube.toLowerCase()}`;
			if (k > 0) out.push(...pickAndProbe(`${rp}.tip`, group));
			out.push({ id: id(`${rp}.note`), type: 'note', label: r.label, group, text: `Cart ${i}: ${r.label} From ${r.tube} Into Column ${r.col}` });
			out.push(...dispenseReagent(rp, r, i, group, k + 1 === reagents.length));
			// drop_tip(): lift, drop.
			out.push(lift(`${rp}.drop-lift`, group));
			out.push({ id: id(`${rp}.drop`), type: 'dropTip', label: 'Drop Tip', group });
		});
		return out;
	};

	// ── OT-2 track ───────────────────────────────────────────────────────────
	const ot2: Step[] = [];
	const S = 'Start-Up';
	// No start home (as wax): the runner homes in its setup when needed; the first lift is a full Z home.
	ot2.push(...pickAndProbe('ot2.start', S));
	ot2.push(signal('ot2.start.calibrated', 'calibrated', S, 'Signal Calibrated'));
	ot2.push(...parkFor('ot2.start.park', S, null));

	for (let i = 1; i <= carts; i++) {
		const G = `Cart ${i}`;
		ot2.push(waitFor(`ot2.c${i}.wait-on-stage`, `onStage:${i}`, G, `Wait For Cart ${i} On Stage`));
		// go_to_scan_position()
		ot2.push(lift(`ot2.c${i}.scan.lift`, G));
		ot2.push({ id: id(`ot2.c${i}.scan.move`), type: 'move', label: 'Move To Scan', group: G, to: { ...scanTarget }, direct: false, zone: 'scan' });
		ot2.push({ id: id(`ot2.c${i}.scan.read`), type: 'scanBarcode', label: 'Scan Barcode', group: G, cart: i, source: options.scanSource, timeoutMs: SCAN_TIMEOUT_MS });
		ot2.push({ id: id(`ot2.c${i}.check`), type: 'checkCart', label: 'Check Cart', group: G, cart: i, timeoutMs: CHECK_CART_TIMEOUT_MS, offline: 'pause', ...(prefetch ? { prefetch: { ...prefetch } } : {}) });
		ot2.push(signal(`ot2.c${i}.decided`, `decided:${i}`, G, `Signal Decided ${i}`));
		const fill: Step[] = [
			...fillCart(i, G),
			{ id: id(`ot2.c${i}.fill.outcome`), type: 'cartOutcome', label: 'Cart Filled', group: G, cart: i, outcome: 'filled' },
			// The next cart's first tip, probed before the stage is called clear.
			...(i < carts ? pickAndProbe(`ot2.c${i}.fill.next`, G) : []),
			...parkFor(`ot2.c${i}.fill.park`, G, i)
		];
		const skip: Step[] = [
			{ id: id(`ot2.c${i}.skip.outcome`), type: 'cartOutcome', label: 'Cart Skipped', group: G, cart: i, outcome: 'skipped' },
			// The parked tip is empty and probed: kept for the next cart.
			...parkFor(`ot2.c${i}.skip.park`, G, i),
			// finish()'s drop_tip(): only the last cart's skip leaves a tip on. It sits in this branch
			// (not behind a Wind-Down ifDecision) so every path drops exactly the tip it holds.
			...(i === carts ? [lift('ot2.end.lift-drop', 'Wind-Down'), { id: id('ot2.end.drop'), type: 'dropTip', label: 'Drop Tip', group: 'Wind-Down' } as Step] : [])
		];
		ot2.push({ id: id(`ot2.c${i}.decide`), type: 'ifDecision', label: `Fill Or Skip Cart ${i}`, group: G, cart: i, fill, skip });
	}

	// finish(): the last park_for already left the gantry lifted at the first tube's top with clear:N said,
	// so its lift and tube-top move are not repeated; the tip drop is in the last cart's skip branch.
	const W = 'Wind-Down';
	if (options.finalHome) ot2.push({ id: id('ot2.end.home'), type: 'home', label: 'Home', group: W });
	ot2.push(signal('ot2.end.done', 'done', W, 'Signal Done'));

	// ── Arm track (shared with wax) ──────────────────────────────────────────
	const { grab, withdraw } = inputs.arm;
	const { arm, plays } = buildArmTrack({ carts, chainGrab: options.chainGrab, grab, withdraw, fail, rateHz: inputs.arm.rateHz, id, startGroup: S });

	// ── Safe Stop (answer 10): blow back into the held tube, then drop the tip ──
	const X = 'Safe Stop';
	const safeStop: Step[] = [
		{ id: id('safe.lift'), type: 'lift', label: 'Lift', group: X },
		{ id: id('safe.tube'), type: 'moveToWell', label: 'Move To Tube Top', group: X, labware: 'tuberack', well: 'held', origin: 'top', offset: { x: 0, y: 0, z: 0 } },
		{ id: id('safe.blowout'), type: 'blowOut', label: 'Blow Out', group: X, labware: 'tuberack', well: 'held', flowRate: P300_FLOW_UL_S, draw: true, origin: 'bottom', offset: { x: 0, y: 0, z: BLOW_OUT_ABOVE_BOTTOM_MM } },
		{ id: id('safe.lift-drop'), type: 'lift', label: 'Lift', group: X },
		{ id: id('safe.drop'), type: 'dropTip', label: 'Drop Tip', group: X },
		{ id: id('safe.home'), type: 'home', label: 'Home', group: X }
	];

	// ── Zones ────────────────────────────────────────────────────────────────
	const m = ZONE_MARGIN_MM;
	const wx = targets.map((t) => t.x);
	const wy = targets.map((t) => t.y);
	const adj = Math.max(0, cal.maxAdjust);
	const g = REAGENT_PROBE_GEOMETRY;
	const tubeBox = labwareBox(inputs.tuberack.definition, TUBERACK_SLOT, tubeOffset);
	const tipBox = labwareBox(inputs.tiprack.definition, TIPRACK_SLOT, tipOffset);
	const trash = slotOrigin(TRASH_SLOT);
	const zones: ZoneBox[] = [
		{
			name: 'stage',
			min: { x: r3(Math.min(...wx) - adj - m), y: r3(Math.min(...wy) - adj - m), z: 0 },
			max: { x: r3(Math.max(...wx) + adj + m), y: r3(Math.max(...wy) + adj + m), z: r3(Math.max(...targets.map((t) => t.z)) + PREJUMP_MM + m) }
		},
		{
			// _probe_once with the p300 start points: X sweep from cal_x−1.4 down 5 mm, Y sweep from cal_y−7.5 down 5 mm, exit (cal+2, cal+1), hover z_cal+60.
			name: 'calibrator',
			min: { x: r3(cal.x + g.xStart.dx - 5.1 - m), y: r3(cal.y + g.yStart.dy - 5.1 - m), z: 0 },
			max: { x: r3(cal.x + g.yStart.dx + m), y: r3(cal.y + g.exit.dy + m), z: r3(cal.z + 60 + m) }
		},
		{ name: 'tube', min: tubeBox.min, max: tubeBox.max },
		{ name: 'tiprack', min: tipBox.min, max: tipBox.max },
		{ name: 'trash', min: { x: trash.x, y: trash.y, z: 0 }, max: { x: r3(trash.x + SLOT_SIZE.x), y: r3(trash.y + SLOT_SIZE.y), z: FIXED_TRASH_HEIGHT_MM } },
		{ name: 'scan', min: { x: r3(scanTarget.x - m), y: r3(scanTarget.y - m), z: r3(scanTarget.z - m) }, max: { x: r3(scanTarget.x + m), y: r3(scanTarget.y + m), z: r3(scanTarget.z) } }
	];
	const B = DECK_BOUNDS;
	for (const z of zones) {
		z.min = { x: r3(Math.max(B.min.x, z.min.x)), y: r3(Math.max(B.min.y, z.min.y)), z: r3(Math.max(B.min.z, z.min.z)) };
		z.max = { x: r3(Math.min(B.max.x, z.max.x)), y: r3(Math.min(B.max.y, z.max.y)), z: r3(Math.min(B.max.z, z.max.z)) };
	}

	// ── The program ─────────────────────────────────────────────────────────
	const program: StepProgram = {
		schema: STEP_PROGRAM_SCHEMA,
		meta: {
			name: ctx.name,
			kind: 'arm-reagent-line',
			fluid: 'reagent',
			carts,
			compiledAt: ctx.compiledAt,
			compiledBy: ctx.compiledBy,
			compilerVersion,
			inputs: {
				robot: inputs.robot,
				cart,
				scan,
				scanTipEnd: scanTarget,
				tipLength: tipLen,
				dispenseDepth,
				channels: inputs.channels,
				wellVolume,
				reagents: reagents.map((r) => ({ key: r.key, label: r.label, tube: r.tube, column: r.col, wells: r.wells.map((t) => t.name), trips: reagentTrips(r.wells.length, wellVolume) })),
				fillWells: targets.map((t) => t.name),
				calibrator: inputs.calibrator,
				useTipCalibration: !!inputs.useTipCalibration,
				tiprack: { loadName: inputs.tiprack.loadName, offset: tipOffset },
				tuberack: { loadName: inputs.tuberack.loadName, offset: tubeOffset },
				tip: inputs.tip,
				arm: {
					grab: animRef(grab),
					withdraw: animRef(withdraw),
					fail: animRef(fail),
					rateHz: inputs.arm.rateHz ?? null,
					rates: { grab: grab.rateHz ?? null, withdraw: withdraw.rateHz ?? null, fail: fail.rateHz ?? null }
				},
				options: reagentMetaOptions(options),
				delays,
				sources: inputs.sources ?? {}
			}
		},
		robot: { id: inputs.robot.id, name: inputs.robot.name, slot: inputs.robot.slot },
		setup: {
			pipette: { name: REAGENT_PIPETTE.name, mount: REAGENT_PIPETTE.mount },
			labware: [
				{ role: 'tiprack', slot: TIPRACK_SLOT, loadName: inputs.tiprack.loadName, definition: inputs.tiprack.definition, offset: tipOffset },
				{ role: 'tuberack', slot: TUBERACK_SLOT, loadName: inputs.tuberack.loadName, definition: inputs.tuberack.definition, offset: tubeOffset }
			],
			maxPerAspiration: REAGENT_MAX_PER_ASPIRATION_UL,
			tipCapacity: REAGENT_TIP_CAPACITY_UL,
			firstTipIndex: firstTip,
			tipIndexExact: !!inputs.tip.exact,
			tiprackRefilled: !!inputs.tip.refilled,
			tipsInRack: wells.length,
			sourceVolume: Object.values(sourceVolumes).reduce((a, b) => a + b, 0),
			tubeModel: tubeModels[0],
			tubeModels,
			sourceVolumes,
			tipTracker: 'reagent'
		},
		zones,
		liftedZ: LIFTED_Z_MM,
		bounds: { min: { ...DECK_BOUNDS.min }, max: { ...DECK_BOUNDS.max } },
		tracks: { ot2, arm },
		safeStop,
		runner: { lookahead: options.lookahead, armPiUrl: ARM_PI_URL, armLinkLostMs: ARM_LINK_LOST_MS }
	};

	stampRecordings(program, plays, compilerVersion, ctx);
	return program;
}
