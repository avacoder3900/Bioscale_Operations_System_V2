/**
 * compileArmWaxLine — the body (STEP-PROGRAM-1 §6). Mirrors
 * protocols/Wax_Filling_GEN7_ArmStage.py function by function; the comments
 * name the .py function each block reproduces. Pure: no I/O, no clock, no
 * randomness (the compile time comes in through ctx).
 *
 * OT-2 track (one run, N carts, one tip):
 *   Start-Up   home · lift · pick up · probe · signal calibrated · park_for(1)
 *   Cart i     wait onStage:i · lift · scan move · scan · check · signal decided:i ·
 *              ifDecision i { fill: lift (§14.6) · fill_cart … signal filled:i … park_for(i+1, clear_of=i)
 *                             skip: lift · tube top · signal clear:i · park }
 *   Wind-Down  finish(): lift · tube top · (blow out if the last cart was skipped) · lift · drop tip · home · signal done
 * Arm track:
 *   wait calibrated · play grab · signal onStage:1 ·
 *   per cart: wait decided:i · ifDecision i { fill: wait filled:i · withdraw (+ grab chained)
 *                                             skip: wait clear:i · fail · grab } · signal onStage:i+1
 *   (no chainGrab: the fill branch's grab of the next cart waits for clear:i, §14.8)
 *
 * Decisions at integration (spec §14) this file carries:
 *   §14.6  a full lift between the scan position and the fill branch's first settle
 *          (the .py moves there without one; the lift rule wins);
 *   §14.7  no fail animation → refused, "Fail Animation Required";
 *   §14.9  dry = the .py with wax off: no settle ritual, no after-aspirate delay, no blow-outs;
 *   §14.13 each animation plays at its own rateHz (a chained withdraw + grab at the
 *          default rate, as the retired protocol mode's playChain did).
 */
import type {
	CompileOptions,
	LiftStep,
	PlayArmStep,
	Point3,
	Step,
	StepProgram,
	ZoneBox
} from '../types';
import { STEP_PROGRAM_SCHEMA } from '../types';
import { CART_CHECK_MAX_AGE_DEFAULT_S, CART_CHECK_MAX_AGE_MAX_S, CART_CHECK_MAX_AGE_MIN_S } from '../cart-check';
import { DEFAULT_RATE_HZ } from '$lib/robot-arm/animation';
import { composePlay, stampJsonl, type ComposedPlay } from './arm';
import {
	ARM_LINK_LOST_MS,
	ARM_PI_URL,
	ARRIVAL_TOLERANCE_STEPS,
	ASPIRATE_COVER_MM,
	ASPIRATE_FLOW_UL_S,
	BLOWOUT_FLOW_UL_S,
	CART_DISPENSE_FLOW_UL_S,
	CHECK_CART_TIMEOUT_MS,
	DEAD_VOLUME_UL,
	DECK_BOUNDS,
	DELAY_DEFAULTS,
	DRIP_BACK_FLOW_UL_S,
	DRIP_BACK_UL,
	FIXED_TRASH_HEIGHT_MM,
	LIFTED_Z_MM,
	MAX_ASPIRATE_DEPTH_MM,
	MAX_PER_ASPIRATION_UL,
	MIN_TAUGHT_MM,
	PIPETTE,
	PREJUMP_MM,
	RTP_RANGES,
	SCAN_TIMEOUT_MS,
	SETTLE_BELOW_TOP_MM,
	SLOT_SIZE,
	TIP_CAPACITY_UL,
	TIPRACK_SLOT,
	TOUCH_TIP_RADIUS,
	TOUCH_TIP_RADIUS_MAX,
	TOUCH_TIP_RADIUS_MIN,
	TOUCH_TIP_SPEED_MAX_MM_S,
	TOUCH_TIP_SPEED_MIN_MM_S,
	TOUCH_TIP_SPEED_MM_S,
	TOUCH_TIP_V_OFFSET_MM,
	TRASH_SLOT,
	TUBE_TABLE_2ML,
	TUBERACK_SLOT,
	WAX_WELL,
	ZONE_MARGIN_MM,
	slotOrigin,
	type DelayKey
} from './constants';
import { canonicalJson, hash8 } from './hash';
import { labwareBox, tipLength, tipWells, wellDeckPoints } from './labware';
import { fillHoles, planTrips, sourceVolume, type Batch, type FillHole } from './plan';
import type { CompileContext, CompileInputs } from './index';

const r3 = (n: number) => Math.round(n * 1000) / 1000;

function finite(n: unknown, what: string): number {
	const v = Number(n);
	if (!Number.isFinite(v)) throw new Error(`${what} Is Not A Number`);
	return v;
}

function inRange(v: number, [min, max]: readonly [number, number], what: string): void {
	if (!(v >= min - 1e-9 && v <= max + 1e-9)) throw new Error(`${what} Must Be ${min} To ${max}`);
}

/** options.delays over the defaults; an unknown key or a negative value is refused. */
export function resolveDelays(over: Record<string, number> | undefined): Record<DelayKey, number> {
	const out: Record<DelayKey, number> = { ...DELAY_DEFAULTS };
	for (const [k, v] of Object.entries(over ?? {})) {
		if (!(k in DELAY_DEFAULTS)) throw new Error(`Unknown Delay ${k}`);
		const s = Number(v);
		if (!Number.isFinite(s) || s < 0) throw new Error(`Delay ${k} Must Be 0 Or More`);
		out[k as DelayKey] = s;
	}
	return out;
}

/** cartCheckMaxAgeS, defaulted and range-checked (s). */
function prefetchMaxAge(raw: unknown): number {
	if (raw == null) return CART_CHECK_MAX_AGE_DEFAULT_S;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < CART_CHECK_MAX_AGE_MIN_S || n > CART_CHECK_MAX_AGE_MAX_S) {
		throw new Error(`Snapshot Max Age Must Be ${CART_CHECK_MAX_AGE_MIN_S} To ${CART_CHECK_MAX_AGE_MAX_S} s`);
	}
	return n;
}

/**
 * The options recorded in meta.inputs: a Live program records exactly what it
 * did before Cart Check existed (no cartCheck keys), so its text and stamp are
 * byte-identical to today's.
 */
function liveOptionsAsBefore(options: CompileOptions): CompileOptions {
	if (options.cartCheck === 'prefetched') return options;
	if (!('cartCheck' in options) && !('cartCheckMaxAgeS' in options)) return options;
	const { cartCheck: _c, cartCheckMaxAgeS: _m, ...rest } = options;
	return rest;
}

export function compileImpl(inputs: CompileInputs, options: CompileOptions, ctx: CompileContext, compilerVersion: string): StepProgram {
	// ── Inputs, checked the way the .py refuses them ─────────────────────────
	const carts = Number(options.carts);
	if (!Number.isInteger(carts) || carts < 1 || carts > 24) throw new Error('Carts Must Be 1 To 24');
	if (options.fluid !== 'wax' && options.fluid !== 'dry') throw new Error('Fluid Must Be Wax Or Dry');
	if (options.liftMode !== 'home' && options.liftMode !== 'safeHeight') throw new Error('Lift Mode Must Be Home Or Safe Height');
	if (options.scanSource !== 'ot2-scanner' && options.scanSource !== 'arm-chute') throw new Error('Unknown Scan Source');
	const safeTravelZ = options.liftMode === 'safeHeight' ? finite(options.safeTravelZ, 'Safe Travel Z') : null;
	const wax = options.fluid === 'wax';
	const delays = resolveDelays(options.delays);
	// §14.22 Cart Check: only 'prefetched' changes the program; Live (or absent) compiles exactly as before.
	if (options.cartCheck != null && options.cartCheck !== 'live' && options.cartCheck !== 'prefetched') throw new Error('Cart Check Must Be Live Or Pre-fetched');
	const prefetch = options.cartCheck === 'prefetched' ? { maxAgeS: prefetchMaxAge(options.cartCheckMaxAgeS) } : null;
	const touchTipSpeed = options.touchTipSpeed == null ? TOUCH_TIP_SPEED_MM_S : finite(options.touchTipSpeed, 'Touch Tip Speed');
	inRange(touchTipSpeed, [TOUCH_TIP_SPEED_MIN_MM_S, TOUCH_TIP_SPEED_MAX_MM_S], 'Touch Tip Speed');
	const touchTipRadius = options.touchTipRadius == null ? TOUCH_TIP_RADIUS : finite(options.touchTipRadius, 'Touch Tip Radius');
	inRange(touchTipRadius, [TOUCH_TIP_RADIUS_MIN, TOUCH_TIP_RADIUS_MAX], 'Touch Tip Radius');
	const metaOptions = liveOptionsAsBefore(options);
	// §14.7: the protocol mode refuses to start a loop without a fail route, so does the compiler.
	const fail = inputs.arm?.fail;
	if (!fail) throw new Error('Fail Animation Required');

	const cart = {
		x: finite(inputs.cart.x, 'Cart X'),
		y: finite(inputs.cart.y, 'Cart Y'),
		z: finite(inputs.cart.z, 'Cart Z'),
		rotationDeg: Number(inputs.cart.rotationDeg) || 0,
		holeOffsets: inputs.cart.holeOffsets ?? []
	};
	// cart_taught / scan_taught: the .py refuses 0 ("never taught") before any motion.
	if (cart.x < MIN_TAUGHT_MM || cart.y < MIN_TAUGHT_MM || cart.z < MIN_TAUGHT_MM) throw new Error('Cart Location Not Taught');
	const scan = { x: finite(inputs.scan.x, 'Scan X'), y: finite(inputs.scan.y, 'Scan Y'), z: finite(inputs.scan.z, 'Scan Z') };
	if (scan.x < MIN_TAUGHT_MM || scan.y < MIN_TAUGHT_MM || scan.z < MIN_TAUGHT_MM) throw new Error('Scan Position Not Taught');
	const dispenseDepth = finite(inputs.dispenseDepth, 'Dispense Depth');
	const remainder = finite(inputs.aspirateRemainder, 'Aspirate Remainder');
	const cal = {
		x: finite(inputs.calibrator.x, 'Calibrator X'),
		y: finite(inputs.calibrator.y, 'Calibrator Y'),
		z: finite(inputs.calibrator.zCal, 'Calibrator Z'),
		maxAdjust: finite(inputs.calibrator.maxTipAdjust, 'Max Tip Adjust'),
		minTipClearance: finite(inputs.calibrator.minTipClearance, 'Min Tip Clearance')
	};
	const tipOffset = pt(inputs.tiprack.offset);
	const tubeOffset = pt(inputs.tuberack.offset);

	// The ranges the robot enforces on the .py's run-time parameters (it refuses
	// the run otherwise). A Step Program sends raw coordinates, so refuse here.
	const R = RTP_RANGES;
	inRange(cart.x, R.cartXY, 'Cart X');
	inRange(cart.y, R.cartXY, 'Cart Y');
	inRange(cart.z, R.cartZ, 'Cart Z');
	inRange(cart.rotationDeg, R.rotationDeg, 'Cart Rotation');
	inRange(scan.x, R.scanXY, 'Scan X');
	inRange(scan.y, R.scanXY, 'Scan Y');
	inRange(scan.z, R.scanZ, 'Scan Z');
	cart.holeOffsets.forEach((o, i) => {
		if (!o) return;
		for (const axis of ['dx', 'dy', 'dz'] as const) inRange(finite(o[axis] ?? 0, `Hole ${i + 1} ${axis}`), R.holeOffset, `Hole ${i + 1} ${axis}`);
	});
	inRange(dispenseDepth, R.dispenseDepth, 'Dispense Depth');
	inRange(remainder, R.aspirateRemainder, 'Aspirate Remainder');
	inRange(cal.x, R.calXY, 'Calibrator X');
	inRange(cal.y, R.calXY, 'Calibrator Y');
	inRange(cal.z, R.calZ, 'Calibrator Z');
	inRange(cal.maxAdjust, R.maxTipAdjust, 'Max Tip Adjust');
	inRange(cal.minTipClearance, R.minTipClearance, 'Min Tip Clearance');
	for (const g of ['g1', 'g2', 'g3', 'g4'] as const) inRange(finite(inputs.gateVolumes?.[g], `Gate ${g.slice(1)} Volume`), R.gateVolume, `Gate ${g.slice(1)} Volume`);
	for (const [what, o] of [['Tip Rack Offset', tipOffset], ['Tube Rack Offset', tubeOffset]] as const) {
		for (const axis of ['x', 'y', 'z'] as const) inRange(o[axis], R.rackOffset, `${what} ${axis.toUpperCase()}`);
	}

	// targets / fill_rows / plan_batches / source_volume
	const holes = fillHoles(cart, inputs.channels, inputs.gateVolumes);
	const rowsPerTrip = options.rowsPerTrip ?? 1;
	if (rowsPerTrip !== 1 && rowsPerTrip !== 2) throw new Error('Rows Per Trip Must Be 1 Or 2');
	const batches = planTrips(holes, remainder, rowsPerTrip);
	const startVolume = sourceVolume(carts, holes);
	const firstBatchAspirate = batches[0].volume + batches[0].remainder;

	// Labware as the robot resolves it.
	const tube = wellDeckPoints(inputs.tuberack.definition, TUBERACK_SLOT, tubeOffset, WAX_WELL);
	const tipLen = tipLength(inputs.tiprack.definition);
	const wells = tipWells(inputs.tiprack.definition);
	// bims_next_tip_index is 0…95 on the .py (-1 = none); a refilled rack starts from A1 whatever it says.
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
	const lift = (sid: string, group: string, safe: boolean, label = 'Lift'): LiftStep => {
		// §6.6 / §14.23: toZ everywhere except where the position is unknown (the first lift) and the Safe Stop.
		const s: LiftStep = { id: id(sid), type: 'lift', label, group };
		if (safeTravelZ !== null && safe) s.toZ = safeTravelZ;
		return s;
	};
	const delay = (prefix: string, key: DelayKey, group: string, label: string): Step => ({
		id: id(`${prefix}.delay-${key}`),
		type: 'delay',
		label,
		group,
		seconds: delays[key]
	});
	const tubeTop = (sid: string, group: string, label = 'Move To Tube Top'): Step => ({
		id: id(sid),
		type: 'moveToWell',
		label,
		group,
		labware: 'tuberack',
		well: WAX_WELL,
		origin: 'top',
		offset: { x: 0, y: 0, z: 0 }
	});
	const signal = (sid: string, name: string, group: string, label: string): Step => ({ id: id(sid), type: 'signal', label, group, name });
	const waitFor = (sid: string, name: string, group: string, label: string): Step => ({ id: id(sid), type: 'waitFor', label, group, name });

	/** settle_after_aspirate(): wax only. */
	const settle = (prefix: string, group: string): Step[] =>
		wax
			? [
					{
						id: id(`${prefix}.settle.top`),
						type: 'moveToWell',
						label: 'Move Below Tube Top',
						group,
						labware: 'tuberack',
						well: WAX_WELL,
						origin: 'top',
						offset: { x: 0, y: 0, z: -SETTLE_BELOW_TOP_MM }
					},
					delay(`${prefix}.settle`, 'settle', group, 'Settle'),
					{ id: id(`${prefix}.settle.touch`), type: 'touchTip', label: 'Touch Tip', group, labware: 'tuberack', well: WAX_WELL, vOffset: TOUCH_TIP_V_OFFSET_MM, speed: touchTipSpeed, radius: touchTipRadius },
					{
						id: id(`${prefix}.settle.drip`),
						type: 'dispenseToWell',
						label: 'Drip Back',
						group,
						volume: DRIP_BACK_UL,
						flowRate: DRIP_BACK_FLOW_UL_S,
						labware: 'tuberack',
						well: WAX_WELL,
						origin: 'top',
						offset: { x: 0, y: 0, z: 0 },
						draw: true
					}
				]
			: [];

	/** aspirate_batch(): aspirate (or, dry, only the move there), the delay, the settle ritual. */
	const aspirateBatch = (prefix: string, volume: number, group: string): Step[] => [
		{
			id: id(`${prefix}.aspirate`),
			type: 'aspirate',
			label: wax ? 'Aspirate' : 'Move To Aspirate Height',
			group,
			volume,
			flowRate: ASPIRATE_FLOW_UL_S,
			well: WAX_WELL,
			depth: 'tubeModel',
			draw: wax
		},
		...(wax ? [delay(prefix, 'afterAspirate', group, 'After Aspirate')] : []),
		...settle(prefix, group)
	];

	const parkStep = (sid: string, group: string): Step => ({ id: id(sid), type: 'park', label: 'Park In Wax', group, well: WAX_WELL, remainder });

	/**
	 * park_for(cart_index, …, clear_of): lift → tube top → (signal clear) →
	 * aspirate the next cart's first batch when one remains and nothing is held → park.
	 */
	const parkFor = (prefix: string, group: string, o: { clearOf: number | null; aspirate: boolean; liftSafe: boolean }): Step[] => [
		lift(`${prefix}.lift`, group, o.liftSafe),
		tubeTop(`${prefix}.tube`, group),
		...(o.clearOf !== null ? [signal(`${prefix}.clear`, `clear:${o.clearOf}`, group, `Signal Clear ${o.clearOf}`)] : []),
		...(o.aspirate ? aspirateBatch(prefix, firstBatchAspirate, group) : []),
		parkStep(`${prefix}.park`, group)
	];

	/** dispense_batch(): arrive (lift + planned move + settle delay) on a batch's first hole or a row change, else a direct hop. */
	const dispenseBatch = (prefix: string, batch: Batch, cartNo: number, group: string): Step[] => {
		const out: Step[] = [];
		batch.holes.forEach((h: FillHole, idx) => {
			const hp = `${prefix}.h${h.index + 1}`;
			const crossesRow = idx > 0 && h.row !== batch.holes[idx - 1].row;
			// Unrounded, as the .py sends tz + well_prejump_height.
			const over: Point3 = { x: h.x, y: h.y, z: h.z + PREJUMP_MM };
			if (crossesRow || idx === 0) {
				out.push(lift(`${hp}.lift`, group, true));
				out.push({ id: id(`${hp}.arrive`), type: 'move', label: `Arrive Over ${h.name}`, group, to: over, applyAdjust: true, direct: false, zone: 'stage' });
				out.push(delay(hp, 'arriveSettle', group, 'Arrive Settle'));
			} else {
				// Rise straight up first, then hop across (Alejandro, 2026-12-08): Z never climbs while X/Y move,
				// so the tip cannot drag up the hole wall on its way out. Same small height as the .py's hop
				// (hole + prejump); the hop then holds or drops Z, never climbs.
				const prev = batch.holes[idx - 1];
				const riseZ = Math.max(prev.z + PREJUMP_MM, over.z);
				out.push({ id: id(`${hp}.rise`), type: 'move', label: `Rise Over ${prev.name}`, group, to: { x: prev.x, y: prev.y, z: riseZ }, applyAdjust: true, direct: true, zone: 'stage' });
				out.push({ id: id(`${hp}.hop`), type: 'move', label: `Hop To ${h.name}`, group, to: over, applyAdjust: true, direct: true, zone: 'stage' });
			}
			// well_z_depth = -dispense_depth + z_offset (z_offset = the BIMS global offset, 0 on every BIMS run).
			out.push({
				id: id(`${hp}.down`),
				type: 'move',
				label: `Lower Into ${h.name}`,
				group,
				to: { x: h.x, y: h.y, z: h.z - dispenseDepth },
				applyAdjust: true,
				direct: true,
				zone: 'stage'
			});
			out.push({
				id: id(`${hp}.dispense`),
				type: 'dispense',
				label: `Dispense ${h.name}`,
				group,
				volume: h.volume,
				flowRate: CART_DISPENSE_FLOW_UL_S,
				draw: wax,
				hole: h.name,
				cart: cartNo
			});
		});
		return out;
	};

	/** fill_cart(): every batch; the first is already in the tip (it was parked with it). */
	const fillCart = (i: number, group: string): Step[] => {
		const out: Step[] = [];
		batches.forEach((batch, bi) => {
			const bp = `ot2.c${i}.fill.b${bi + 1}`;
			if (bi === 0) {
				// §14.6: the .py goes from the scan position to the tube settle point without a lift; the lift rule wins.
				// Dry has no settle ritual: the first hole's arrival lifts anyway.
				const ritual = settle(bp, group);
				if (ritual.length) out.push(lift(`${bp}.settle.lift`, group, true), ...ritual);
			}
			else out.push(...aspirateBatch(bp, batch.volume + batch.remainder, group));
			out.push(...dispenseBatch(bp, batch, i, group));
			const last = bi + 1 === batches.length;
			// leave(): straight up to the Safe Height. The arm only meets the OT-2 at the scanner (§14.23),
			// so the last batch's lift no longer needs a full home before 'filled'.
			out.push(lift(`${bp}.lift`, group, true));
			if (last) out.push(signal(`ot2.c${i}.fill.filled`, `filled:${i}`, group, `Signal Filled ${i}`));
			if (wax) out.push({ id: id(`${bp}.blowout`), type: 'blowOut', label: 'Blow Out', group, labware: 'tuberack', well: WAX_WELL, flowRate: BLOWOUT_FLOW_UL_S, draw: true });
		});
		return out;
	};

	// ── OT-2 track ───────────────────────────────────────────────────────────
	const ot2: Step[] = [];
	const S = 'Start-Up';
	// No start home (2026-12-08): the runner homes in its setup only when something changed since
	// the last clean run. The position is unknown here, so the first lift is a full Z home.
	// pick_up_and_calibrate_tip(): lift → pick up → probe (the arm is waiting for 'calibrated').
	ot2.push(lift('ot2.start.lift', S, false));
	ot2.push({ id: id('ot2.start.pick'), type: 'pickUpTip', label: 'Pick Up Tip', group: S, well: 'next' });
	ot2.push({
		id: id('ot2.start.probe'),
		type: 'probeTip',
		label: 'Probe Tip',
		group: S,
		calibrator: { x: cal.x, y: cal.y, z: cal.z },
		maxAdjust: cal.maxAdjust,
		retryWithFreshTip: true,
		enabled: !!inputs.useTipCalibration
	});
	ot2.push(signal('ot2.start.calibrated', 'calibrated', S, 'Signal Calibrated'));
	// park_for(1): the grab plays meanwhile; the stage and calibrator are not collision zones (§14.23).
	ot2.push(...parkFor('ot2.start.park', S, { clearOf: null, aspirate: true, liftSafe: true }));

	for (let i = 1; i <= carts; i++) {
		const G = `Cart ${i}`;
		ot2.push(waitFor(`ot2.c${i}.wait-on-stage`, `onStage:${i}`, G, `Wait For Cart ${i} On Stage`));
		// go_to_scan_position()
		ot2.push(lift(`ot2.c${i}.scan.lift`, G, true));
		ot2.push({ id: id(`ot2.c${i}.scan.move`), type: 'move', label: 'Move To Scan', group: G, to: { ...scanTarget }, direct: false, zone: 'scan' });
		ot2.push({ id: id(`ot2.c${i}.scan.read`), type: 'scanBarcode', label: 'Scan Barcode', group: G, cart: i, source: options.scanSource, timeoutMs: SCAN_TIMEOUT_MS });
		ot2.push({ id: id(`ot2.c${i}.check`), type: 'checkCart', label: 'Check Cart', group: G, cart: i, timeoutMs: CHECK_CART_TIMEOUT_MS, offline: 'pause', ...(prefetch ? { prefetch: { ...prefetch } } : {}) });
		ot2.push(signal(`ot2.c${i}.decided`, `decided:${i}`, G, `Signal Decided ${i}`));
		const fill: Step[] = [
			...fillCart(i, G),
			{ id: id(`ot2.c${i}.fill.outcome`), type: 'cartOutcome', label: 'Cart Filled', group: G, cart: i, outcome: 'filled' },
			// park_for(i+1, clear_of=i): the arm's withdraw plays meanwhile; Safe Height is enough (§14.23).
			...parkFor(`ot2.c${i}.fill.park`, G, { clearOf: i, aspirate: i < carts, liftSafe: true })
		];
		const skip: Step[] = [
			{ id: id(`ot2.c${i}.skip.outcome`), type: 'cartOutcome', label: 'Cart Skipped', group: G, cart: i, outcome: 'skipped' },
			// park_for(i+1, holding, clear_of=i): the tip still holds its batch, so no aspirate. The arm waits for 'clear'.
			...parkFor(`ot2.c${i}.skip.park`, G, { clearOf: i, aspirate: false, liftSafe: true })
		];
		ot2.push({ id: id(`ot2.c${i}.decide`), type: 'ifDecision', label: `Fill Or Skip Cart ${i}`, group: G, cart: i, fill, skip });
	}

	// finish(): the last withdraw / fail may be playing throughout; Safe Height is enough (§14.23).
	const W = 'Wind-Down';
	ot2.push(lift('ot2.end.lift', W, true));
	ot2.push(tubeTop('ot2.end.tube', W));
	if (wax) {
		// `if holding and wax: blow_out` — the tip holds wax only when the last cart was skipped.
		ot2.push({
			id: id('ot2.end.if-held'),
			type: 'ifDecision',
			label: `If Cart ${carts} Skipped`,
			group: W,
			cart: carts,
			fill: [],
			skip: [{ id: id('ot2.end.blowout'), type: 'blowOut', label: 'Blow Out', group: W, labware: 'tuberack', well: WAX_WELL, flowRate: BLOWOUT_FLOW_UL_S, draw: true }]
		});
	}
	ot2.push(lift('ot2.end.lift-drop', W, true));
	ot2.push({ id: id('ot2.end.drop'), type: 'dropTip', label: 'Drop Tip', group: W });
	if (options.finalHome) ot2.push({ id: id('ot2.end.home'), type: 'home', label: 'Home', group: W });
	ot2.push(signal('ot2.end.done', 'done', W, 'Signal Done'));

	// ── Arm track ────────────────────────────────────────────────────────────
	const arm: Step[] = [];
	const plays: { step: PlayArmStep; play: ComposedPlay }[] = [];
	const play = (sid: string, label: string, group: string, parts: CompileInputs['arm']['grab'][], from: number[] | null): { step: PlayArmStep; end: number[] } => {
		// §14.13: a single animation at its own rate (then arm.rateHz, then the default); a chain at the default, like the retired playChain.
		const rate = parts.length === 1 ? (parts[0].rateHz ?? inputs.arm.rateHz) : DEFAULT_RATE_HZ;
		const p = composePlay(parts, from, rate, label);
		const step: PlayArmStep = {
			id: id(sid),
			type: 'playArm',
			label,
			group,
			animation: p.animation,
			recording: '',
			jsonl: p.jsonl,
			frameCount: p.frameCount,
			durationS: p.durationS,
			startPose: p.startPose,
			endPose: p.endPose,
			arrivalTolerance: ARRIVAL_TOLERANCE_STEPS,
			hasFires: p.hasFires
		};
		plays.push({ step, play: p });
		return { step, end: p.endPose };
	};
	const { grab, withdraw } = inputs.arm;
	arm.push(waitFor('arm.start.wait-calibrated', 'calibrated', S, 'Wait For Calibrated'));
	const g1 = play('arm.start.grab', 'Play Grab', S, [grab], null);
	arm.push(g1.step);
	arm.push(signal('arm.start.on-stage', 'onStage:1', S, 'Signal Cart 1 On Stage'));
	let here = g1.end;
	for (let i = 1; i <= carts; i++) {
		const G = `Cart ${i}`;
		const more = i < carts;
		arm.push(waitFor(`arm.c${i}.wait-decided`, `decided:${i}`, G, `Wait For Decided ${i}`));
		const fillSteps: Step[] = [];
		fillSteps.push(waitFor(`arm.c${i}.fill.wait-filled`, `filled:${i}`, G, `Wait For Filled ${i}`));
		let fillEnd: number[];
		if (options.chainGrab && more) {
			const p = play(`arm.c${i}.fill.withdraw-grab`, 'Play Withdraw And Grab', G, [withdraw, grab], here);
			fillSteps.push(p.step);
			fillEnd = p.end;
		} else {
			const p = play(`arm.c${i}.fill.withdraw`, 'Play Withdraw', G, [withdraw], here);
			fillSteps.push(p.step);
			fillEnd = p.end;
			if (more) {
				// The next grab waits until the OT-2 is back at the tube ('clear'), the protocol mode's gate for a grab.
				fillSteps.push(waitFor(`arm.c${i}.fill.wait-clear`, `clear:${i}`, G, `Wait For Clear ${i}`));
				const g = play(`arm.c${i}.fill.grab`, 'Play Grab', G, [grab], fillEnd);
				fillSteps.push(g.step);
				fillEnd = g.end;
			}
		}
		const skipSteps: Step[] = [waitFor(`arm.c${i}.skip.wait-clear`, `clear:${i}`, G, `Wait For Clear ${i}`)];
		const f = play(`arm.c${i}.skip.fail`, 'Play Fail', G, [fail], here);
		skipSteps.push(f.step);
		let skipEnd = f.end;
		if (more) {
			const g = play(`arm.c${i}.skip.grab`, 'Play Grab', G, [grab], skipEnd);
			skipSteps.push(g.step);
			skipEnd = g.end;
		}
		arm.push({ id: id(`arm.c${i}.decide`), type: 'ifDecision', label: `Fill Or Skip Cart ${i}`, group: G, cart: i, fill: fillSteps, skip: skipSteps });
		if (more) arm.push(signal(`arm.c${i}.on-stage-next`, `onStage:${i + 1}`, G, `Signal Cart ${i + 1} On Stage`));
		// Both branches end on the grab's last pose when another cart follows.
		here = fillEnd;
	}

	// ── Safe Stop (spec §7.3) ───────────────────────────────────────────────
	const X = 'Safe Stop';
	const safeStop: Step[] = [
		{ id: id('safe.lift'), type: 'lift', label: 'Lift', group: X },
		tubeTop('safe.tube', X),
		...(wax ? [{ id: id('safe.blowout'), type: 'blowOut', label: 'Blow Out', group: X, labware: 'tuberack', well: WAX_WELL, flowRate: BLOWOUT_FLOW_UL_S, draw: true } as Step] : []),
		{ id: id('safe.lift-drop'), type: 'lift', label: 'Lift', group: X },
		{ id: id('safe.drop'), type: 'dropTip', label: 'Drop Tip', group: X },
		{ id: id('safe.home'), type: 'home', label: 'Home', group: X }
	];

	// ── Zones (the checker and the live guard) ──────────────────────────────
	const m = ZONE_MARGIN_MM;
	const holeX = holes.map((h) => h.x);
	const holeY = holes.map((h) => h.y);
	const adj = Math.max(0, cal.maxAdjust);
	const tubeBox = labwareBox(inputs.tuberack.definition, TUBERACK_SLOT, tubeOffset);
	const tipBox = labwareBox(inputs.tiprack.definition, TIPRACK_SLOT, tipOffset);
	const trash = slotOrigin(TRASH_SLOT);
	const zones: ZoneBox[] = [
		{
			name: 'stage',
			min: { x: r3(Math.min(...holeX) - adj - m), y: r3(Math.min(...holeY) - adj - m), z: 0 },
			max: { x: r3(Math.max(...holeX) + adj + m), y: r3(Math.max(...holeY) + adj + m), z: r3(Math.max(...holes.map((h) => h.z)) + PREJUMP_MM + m) }
		},
		{
			// _probe_once: X sweep from cal_x−0.6 down 5 mm, Y sweep from cal_y−7.5 down 5 mm, exit at (cal+2, cal+1) up to the hover at z_cal+60.
			name: 'calibrator',
			min: { x: r3(cal.x - 0.6 - 5.1 - m), y: r3(cal.y - 7.5 - 5.1 - m), z: 0 },
			max: { x: r3(cal.x + 8.829 + m), y: r3(cal.y + 1.0 + m), z: r3(cal.z + 60 + m) }
		},
		{ name: 'tube', min: tubeBox.min, max: { ...tubeBox.max, z: r3(Math.max(tubeBox.max.z, tube.top.z)) } },
		{ name: 'tiprack', min: tipBox.min, max: tipBox.max },
		{ name: 'trash', min: { x: trash.x, y: trash.y, z: 0 }, max: { x: r3(trash.x + SLOT_SIZE.x), y: r3(trash.y + SLOT_SIZE.y), z: FIXED_TRASH_HEIGHT_MM } },
		{ name: 'scan', min: { x: r3(scanTarget.x - m), y: r3(scanTarget.y - m), z: r3(scanTarget.z - m) }, max: { x: r3(scanTarget.x + m), y: r3(scanTarget.y + m), z: r3(scanTarget.z) } }
	];

	// Deck regions never reach past the gantry's reach (a rack offset can push a footprint over the edge).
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
			kind: 'arm-wax-line',
			fluid: options.fluid,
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
				gateVolumes: inputs.gateVolumes,
				fillHoles: holes.map((h) => h.name),
				batches: batches.map((b) => ({ holes: b.holes.map((h) => h.name), volume: b.volume })),
				calibrator: inputs.calibrator,
				useTipCalibration: !!inputs.useTipCalibration,
				aspirateRemainder: remainder,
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
				options: metaOptions,
				delays,
				sources: inputs.sources ?? {}
			}
		},
		robot: { id: inputs.robot.id, name: inputs.robot.name, slot: inputs.robot.slot },
		setup: {
			pipette: { name: PIPETTE.name, mount: PIPETTE.mount },
			labware: [
				{ role: 'tiprack', slot: TIPRACK_SLOT, loadName: inputs.tiprack.loadName, definition: inputs.tiprack.definition, offset: tipOffset },
				{ role: 'tuberack', slot: TUBERACK_SLOT, loadName: inputs.tuberack.loadName, definition: inputs.tuberack.definition, offset: tubeOffset }
			],
			maxPerAspiration: MAX_PER_ASPIRATION_UL,
			tipCapacity: TIP_CAPACITY_UL,
			firstTipIndex: firstTip,
			tipIndexExact: !!inputs.tip.exact,
			tiprackRefilled: !!inputs.tip.refilled,
			tipsInRack: wells.length,
			sourceVolume: startVolume,
			tubeModel: {
				well: WAX_WELL,
				rimZ: tube.top.z,
				bottomZ: tube.bottom.z,
				table: TUBE_TABLE_2ML.map(([v, h]) => [v, h] as [number, number]),
				coverMm: ASPIRATE_COVER_MM,
				maxDepthBelowRim: MAX_ASPIRATE_DEPTH_MM,
				minTipClearance: cal.minTipClearance,
				deadVolume: DEAD_VOLUME_UL
			}
		},
		zones,
		liftedZ: LIFTED_Z_MM,
		...(safeTravelZ !== null ? { safeTravelMinY: cal.y } : {}),
		bounds: { min: { ...DECK_BOUNDS.min }, max: { ...DECK_BOUNDS.max } },
		tracks: { ot2, arm },
		safeStop,
		runner: { lookahead: options.lookahead, armPiUrl: ARM_PI_URL, armLinkLostMs: ARM_LINK_LOST_MS }
	};

	// ── Recording names: 'sp-<hash8>-<stepId>', hash8 over the compiled content
	// (recording names blank, recording headers at the epoch, no compile time / author).
	const { meta, ...body } = program;
	const h = hash8(canonicalJson({ compilerVersion, meta: { ...meta, compiledAt: null, compiledBy: null, name: null }, body }));
	for (const { step } of plays) {
		step.recording = `sp-${h}-${step.id}`;
		step.jsonl = stampJsonl(step.jsonl, ctx.compiledAt);
	}
	return program;
}

function pt(p: Partial<Point3> | null | undefined): Point3 {
	return { x: Number(p?.x) || 0, y: Number(p?.y) || 0, z: Number(p?.z) || 0 };
}

function animRef(a: { kind: 'move_set' | 'sequence'; id: string; name: string }) {
	return { kind: a.kind, id: a.id, name: a.name };
}
