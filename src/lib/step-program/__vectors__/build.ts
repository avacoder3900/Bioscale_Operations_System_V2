/**
 * Shared vector fixtures (STEP-PROGRAM-1 §12): hand-written, minimal but
 * realistic Step Programs laid out as §6.1 / §6.2 describe, simulated into
 * {program, scenario, expected} — the cross-language contract the OT-2 runner's
 * tests replay (services/ot2-step-runner/tests).
 *
 * Until the compiler (B) lands, the programs come from buildVectorProgram()
 * below, a small stand-in. The orchestrator regenerates the vectors from the
 * real compiler at integration. Numbers marked PLACEHOLDER are stand-ins; the
 * rest come from protocols/Wax_Filling_GEN7_ArmStage.py or the live labware
 * definitions (backups/calibration-golden-2026-07-29-all-robots-confirmed.json).
 *
 * Regenerate: UPDATE_VECTORS=1 npx vitest run --config tests/vitest.unit.config.ts src/lib/step-program/__vectors__
 */
import { stageTargets } from '$lib/robot-arm/stage-geometry';
import { buildHbGraph, concurrent } from '../check/happens-before';
import { simulate, type SimResult, type SimScenario } from '../simulate';
import { STEP_PROGRAM_SCHEMA } from '../types';
import type { PlayArmStep, Point3, Step, StepProgram, TubeModel, ZoneBox } from '../types';

// ── constants ───────────────────────────────────────────────────────────────

/** From the .py. */
export const PY = {
	maxPerAspiration: 20,
	tipCapacity: 21,
	deadVolume: 50,
	aspirateCover: 2,
	maxDepthBelowRim: 50 + 0.25,
	aspirateRemainder: 11.5,
	minTipClearance: 1.5,
	maxTipAdjust: 4.0,
	dispenseDepth: -1.0,
	prejump: 5,
	settleBelowRim: 2.3,
	dripVolume: 0.25,
	dripRate: 0.5,
	dispenseRate: 0.325,
	gateVolume: 1.6,
	delays: { arriveSettle: 0.3, afterAspirate: 2, settle: 3 },
	table: [
		[50, 3.8], [100, 4.15], [150, 5.65], [200, 6.57], [300, 7.71], [400, 9.9],
		[500, 11.1], [750, 15.01], [1000, 19.12], [1500, 26.33], [2000, 33.6], [2250, 37.06]
	] as [number, number][],
	/** Calibrator defaults (cal_x / cal_y / z_cal), matched to the confirmed fixtures. */
	cal: { x: 125.181, y: 173.247, z: 34.491 }
} as const;

/**
 * PLACEHOLDER flow rates, µL/s, until the compiler takes them from a recorded
 * run (spec §6.7): the p20_single_gen2 default 7.56 µL/s scaled by the .py's rates.
 */
export const FLOW = {
	aspirate: 7.56,
	dispense: 7.56 * PY.dispenseRate,
	drip: 7.56 * PY.dripRate,
	blowOut: 7.56
} as const;

/** PLACEHOLDER cart, scan and deck numbers (no real calibration in the repo). */
export const PLACE = {
	cart: { x: 300, y: 150, z: 88, rotationDeg: 90 },
	/** Taught scan point = the NOZZLE height; the tip end goes tip length lower. */
	scanNozzle: { x: 350, y: 140, z: 150 },
	liftedZ: 170,
	bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 420, y: 360, z: 200 } },
	safeTravelZ: 140,
	armPiUrl: 'http://169.254.42.1:8000'
} as const;

/** The live cosmasanddamian_96_tiprack_20ul geometry (9 mm pitch from A1 at 14.38, 74.74). */
export function tiprackDefinition() {
	const rows = 'ABCDEFGH'.split('');
	const wells: Record<string, { depth: number; totalLiquidVolume: number; shape: string; diameter: number; x: number; y: number; z: number }> = {};
	const ordering: string[][] = [];
	for (let c = 1; c <= 12; c++) {
		const col: string[] = [];
		rows.forEach((r, ri) => {
			const name = `${r}${c}`;
			col.push(name);
			wells[name] = { depth: 45.66, totalLiquidVolume: 20, shape: 'circular', diameter: 5, x: Math.round((14.38 + 9 * (c - 1)) * 100) / 100, y: Math.round((74.74 - 9 * ri) * 100) / 100, z: 21.62 };
		});
		ordering.push(col);
	}
	return {
		ordering,
		metadata: { displayName: 'Cosmas And Damian 96 Tip Rack 20 µL', displayCategory: 'tipRack', displayVolumeUnits: 'µL', tags: [] },
		dimensions: { xDimension: 127.76, yDimension: 85.48, zDimension: 67.28 },
		wells,
		parameters: { format: 'irregular', quirks: [], isTiprack: true, tipLength: 45.66, isMagneticModuleCompatible: false, loadName: 'cosmasanddamian_96_tiprack_20ul' },
		namespace: 'custom_beta',
		version: 1,
		schemaVersion: 2,
		cornerOffsetFromSlot: { x: 0, y: 0, z: 0 }
	};
}

/** The live cosmas_and_damian_drybath_tuberack geometry (15 × 2 mL; A3 is the wax tube). */
export function tuberackDefinition() {
	const wells: Record<string, { depth: number; totalLiquidVolume: number; shape: string; diameter: number; x: number; y: number; z: number }> = {};
	const ordering: string[][] = [];
	for (let c = 1; c <= 5; c++) {
		const col: string[] = [];
		['A', 'B', 'C'].forEach((r, ri) => {
			const name = `${r}${c}`;
			col.push(name);
			wells[name] = { depth: 38.6, totalLiquidVolume: 2000, shape: 'circular', diameter: 10, x: 35 + 14 * (c - 1), y: 71 - 16 * ri, z: 68.75 };
		});
		ordering.push(col);
	}
	return {
		ordering,
		metadata: { displayName: 'Cosmas And Damian Dry Bath 15 Tube Rack 2000 µL', displayCategory: 'tubeRack', displayVolumeUnits: 'µL', tags: [] },
		dimensions: { xDimension: 127.7, yDimension: 85.48, zDimension: 108 },
		wells,
		parameters: { format: 'irregular', quirks: [], isTiprack: false, isMagneticModuleCompatible: false, loadName: 'cosmas_and_damian_drybath_tuberack' },
		namespace: 'cosmas_damian',
		version: 1,
		schemaVersion: 2,
		cornerOffsetFromSlot: { x: 0, y: 0, z: 0 }
	};
}

// ── the stand-in program builder ────────────────────────────────────────────

export interface VectorProgramOptions {
	name: string;
	carts: number;
	fluid: 'wax' | 'dry';
	liftMode: 'home' | 'safeHeight';
	chainGrab: boolean;
	finalHome: boolean;
	scanSource: 'ot2-scanner' | 'arm-chute';
	/** Stage rows to fill, in fill order (the .py's channels). */
	rows: ('X' | 'W' | 'V')[];
	firstTipIndex: number;
	tipIndexExact: boolean;
	tiprackRefilled: boolean;
	tuberackOffset?: Point3;
	tiprackOffset?: Point3;
}

function pose(base: number): number[] {
	return [2048, 1800 + base, 2300 - base, 2048, 2048, 1500];
}

function play(id: string, label: string, kind: 'grab' | 'withdraw' | 'withdrawGrab' | 'fail', group: string): PlayArmStep {
	const spec = {
		grab: { name: 'Grab Cart', durationS: 12, frames: 360, start: 0, end: 40, fires: false },
		withdraw: { name: 'Withdraw Cart', durationS: 10, frames: 300, start: 40, end: 0, fires: false },
		withdrawGrab: { name: 'Withdraw And Grab', durationS: 20, frames: 600, start: 40, end: 40, fires: false },
		fail: { name: 'Fail Cart', durationS: 9, frames: 270, start: 40, end: 0, fires: true }
	}[kind];
	// PLACEHOLDER recording: two frames standing in for composeAnimationJsonl's output.
	const jsonl = `{"t":0,"goals":${JSON.stringify(pose(spec.start))}}\n{"t":${spec.durationS},"goals":${JSON.stringify(pose(spec.end))}}\n`;
	return {
		id,
		label,
		group,
		type: 'playArm',
		animation: { kind: 'move_set', id: `ms-${kind}`, name: spec.name },
		recording: `sp-00000000-${id}`,
		jsonl,
		frameCount: spec.frames,
		durationS: spec.durationS,
		startPose: pose(spec.start),
		endPose: pose(spec.end),
		arrivalTolerance: 150,
		hasFires: spec.fires
	};
}

export function buildVectorProgram(o: VectorProgramOptions): StepProgram {
	const wax = o.fluid === 'wax';
	const tubeOff = o.tuberackOffset ?? { x: 0, y: 0, z: 0 };
	const tipOff = o.tiprackOffset ?? { x: 0, y: 0, z: 0 };
	const holes = stageTargets(PLACE.cart.x, PLACE.cart.y, PLACE.cart.z, PLACE.cart.rotationDeg).filter((h) =>
		o.rows.includes(h.name.replace(/\d+$/, '') as 'X' | 'W' | 'V')
	);
	// plan_batches: never across a row, never past the usable volume
	const available = PY.maxPerAspiration - PY.aspirateRemainder;
	const batches: (typeof holes)[] = [];
	let i0 = 0;
	while (i0 < holes.length) {
		let vol = 0;
		let n = 0;
		for (let i = i0; i < holes.length; i++) {
			if (vol + PY.gateVolume > available + 1e-9) break;
			if (n > 0 && holes[i].name.replace(/\d+$/, '') !== holes[i0].name.replace(/\d+$/, '')) break;
			vol += PY.gateVolume;
			n++;
		}
		batches.push(holes.slice(i0, i0 + n));
		i0 += n;
	}
	const batchVol = (b: typeof holes) => b.reduce((s) => s + PY.gateVolume, 0);
	const cartVolume = holes.reduce((s) => s + PY.gateVolume, 0);
	const sourceVolume = PY.deadVolume + o.carts * cartVolume;
	const tipLength = 45.66;
	const scanTo = { x: PLACE.scanNozzle.x, y: PLACE.scanNozzle.y, z: Math.max(1.0, PLACE.scanNozzle.z - tipLength) };

	const tubeModel: TubeModel = {
		well: 'A3',
		rimZ: 68.75 + 38.6 + tubeOff.z,
		bottomZ: 68.75 + tubeOff.z,
		table: PY.table.map((r) => [r[0], r[1]] as [number, number]),
		coverMm: PY.aspirateCover,
		maxDepthBelowRim: PY.maxDepthBelowRim,
		minTipClearance: PY.minTipClearance,
		deadVolume: PY.deadVolume
	};

	const ot2: Step[] = [];
	const lift = (id: string, group: string): Step => ({ id, label: 'Lift', group, type: 'lift' });
	const tubeTop = (id: string, group: string): Step => ({
		id, label: 'Move To Tube Top', group, type: 'moveToWell', labware: 'tuberack', well: 'A3', origin: 'top', offset: { x: 0, y: 0, z: 0 }
	});
	const settle = (p: string, group: string): Step[] =>
		wax
			? [
					{ id: `${p}.settle.move`, label: 'Move To Settle Height', group, type: 'moveToWell', labware: 'tuberack', well: 'A3', origin: 'top', offset: { x: 0, y: 0, z: -PY.settleBelowRim } },
					{ id: `${p}.delay.settle`, label: 'Settle', group, type: 'delay', seconds: PY.delays.settle },
					{ id: `${p}.settle.touch`, label: 'Touch Tip', group, type: 'touchTip', labware: 'tuberack', well: 'A3', vOffset: -PY.settleBelowRim },
					{ id: `${p}.settle.drip`, label: 'Drip Back', group, type: 'dispenseToWell', volume: PY.dripVolume, flowRate: FLOW.drip, labware: 'tuberack', well: 'A3', origin: 'top', offset: { x: 0, y: 0, z: 0 }, draw: true }
				]
			: [];
	const aspirate = (p: string, group: string, volume: number): Step[] => [
		{ id: `${p}.aspirate`, label: 'Aspirate', group, type: 'aspirate', volume, flowRate: FLOW.aspirate, well: 'A3', depth: 'tubeModel', draw: wax },
		...(wax ? [{ id: `${p}.delay.afterAspirate`, label: 'After Aspirate', group, type: 'delay', seconds: PY.delays.afterAspirate } as Step] : []),
		...settle(p, group)
	];
	const park = (id: string, group: string): Step => ({ id, label: 'Park In Wax', group, type: 'park', well: 'A3', remainder: PY.aspirateRemainder });

	// Start-Up
	const g0 = 'Start-Up';
	ot2.push(
		{ id: 'ot2.start.home', label: 'Home', group: g0, type: 'home' },
		lift('ot2.start.lift', g0),
		{ id: 'ot2.start.tip', label: 'Pick Up Tip', group: g0, type: 'pickUpTip', well: 'next' },
		{ id: 'ot2.start.probe', label: 'Probe Tip', group: g0, type: 'probeTip', calibrator: { ...PY.cal }, maxAdjust: PY.maxTipAdjust, retryWithFreshTip: true, enabled: true },
		{ id: 'ot2.start.calibrated', label: 'Signal Calibrated', group: g0, type: 'signal', name: 'calibrated' },
		lift('ot2.start.park.lift', g0),
		tubeTop('ot2.start.park.tube', g0),
		...aspirate('ot2.start.park.b1', g0, batchVol(batches[0]) + PY.aspirateRemainder),
		park('ot2.start.park', g0)
	);

	for (let c = 1; c <= o.carts; c++) {
		const g = `Cart ${c}`;
		const p = `ot2.c${c}`;
		ot2.push(
			{ id: `${p}.wait`, label: `Wait On Stage ${c}`, group: g, type: 'waitFor', name: `onStage:${c}` },
			lift(`${p}.scan.lift`, g),
			{ id: `${p}.scan.move`, label: 'Move To Scan', group: g, type: 'move', to: { ...scanTo }, direct: false, zone: 'scan' },
			{ id: `${p}.scan`, label: 'Scan Barcode', group: g, type: 'scanBarcode', cart: c, source: o.scanSource, timeoutMs: 3000 },
			{ id: `${p}.check`, label: 'Check Cart', group: g, type: 'checkCart', cart: c, timeoutMs: 10000, offline: 'pause' },
			{ id: `${p}.decided`, label: 'Signal Decided', group: g, type: 'signal', name: `decided:${c}` }
		);
		const fill: Step[] = [];
		batches.forEach((batch, bi) => {
			const bp = `${p}.fill.b${bi + 1}`;
			// The .py goes from the scan point to the tube for this settle WITHOUT a
			// lift; the lift rule (§11) needs one, so the stand-in adds it.
			if (bi === 0) fill.push(...(wax ? [lift(`${bp}.settle.lift`, g)] : []), ...settle(bp, g));
			else fill.push(...aspirate(bp, g, batchVol(batch) + PY.aspirateRemainder));
			batch.forEach((h, k) => {
				const hp = `${bp}.${h.name}`;
				const rowChange = k > 0 && h.name.replace(/\d+$/, '') !== batch[k - 1].name.replace(/\d+$/, '');
				if (k === 0 || rowChange) {
					fill.push(
						lift(`${hp}.lift`, g),
						{ id: `${hp}.arrive`, label: `Arrive ${h.name}`, group: g, type: 'move', to: { x: h.x, y: h.y, z: h.z + PY.prejump }, applyAdjust: true, direct: false, zone: 'stage' },
						{ id: `${hp}.delay.arriveSettle`, label: 'Arrive Settle', group: g, type: 'delay', seconds: PY.delays.arriveSettle }
					);
				} else {
					fill.push({ id: `${hp}.hop`, label: `Hop To ${h.name}`, group: g, type: 'move', to: { x: h.x, y: h.y, z: h.z + PY.prejump }, applyAdjust: true, direct: true, zone: 'stage' });
				}
				fill.push(
					{ id: `${hp}.down`, label: `Down ${h.name}`, group: g, type: 'move', to: { x: h.x, y: h.y, z: h.z - PY.dispenseDepth }, applyAdjust: true, direct: true, zone: 'stage' },
					{ id: `${hp}.dispense`, label: `Dispense ${h.name}`, group: g, type: 'dispense', volume: PY.gateVolume, flowRate: FLOW.dispense, draw: wax, hole: h.name, cart: c }
				);
			});
			fill.push(lift(`${bp}.lift`, g));
			if (bi === batches.length - 1) fill.push({ id: `${p}.filled`, label: 'Signal Filled', group: g, type: 'signal', name: `filled:${c}` });
			if (wax) fill.push({ id: `${bp}.blowout`, label: 'Blow Out', group: g, type: 'blowOut', labware: 'tuberack', well: 'A3', flowRate: FLOW.blowOut, draw: true });
		});
		fill.push(
			{ id: `${p}.fill.outcome`, label: 'Cart Filled', group: g, type: 'cartOutcome', cart: c, outcome: 'filled' },
			lift(`${p}.fill.park.lift`, g),
			tubeTop(`${p}.fill.park.tube`, g),
			{ id: `${p}.fill.clear`, label: 'Signal Clear', group: g, type: 'signal', name: `clear:${c}` },
			...(c < o.carts ? aspirate(`${p}.fill.park.b1`, g, batchVol(batches[0]) + PY.aspirateRemainder) : []),
			park(`${p}.fill.park`, g)
		);
		const skip: Step[] = [
			{ id: `${p}.skip.outcome`, label: 'Cart Skipped', group: g, type: 'cartOutcome', cart: c, outcome: 'skipped' },
			lift(`${p}.skip.park.lift`, g),
			tubeTop(`${p}.skip.park.tube`, g),
			{ id: `${p}.skip.clear`, label: 'Signal Clear', group: g, type: 'signal', name: `clear:${c}` },
			park(`${p}.skip.park`, g)
		];
		ot2.push({ id: `${p}.decision`, label: 'Fill Or Skip', group: g, type: 'ifDecision', cart: c, fill, skip });
	}
	const gw = 'Wind-Down';
	ot2.push(
		lift('ot2.end.lift1', gw),
		tubeTop('ot2.end.tube', gw),
		...(wax ? [{ id: 'ot2.end.blowout', label: 'Blow Out', group: gw, type: 'blowOut', labware: 'tuberack', well: 'A3', flowRate: FLOW.blowOut, draw: true } as Step] : []),
		lift('ot2.end.lift2', gw),
		{ id: 'ot2.end.droptip', label: 'Drop Tip', group: gw, type: 'dropTip' },
		...(o.finalHome ? [{ id: 'ot2.end.home', label: 'Home', group: gw, type: 'home' } as Step] : []),
		{ id: 'ot2.end.done', label: 'Signal Done', group: gw, type: 'signal', name: 'done' }
	);

	// Arm track
	const arm: Step[] = [
		{ id: 'arm.start.wait', label: 'Wait Calibrated', group: g0, type: 'waitFor', name: 'calibrated' },
		play('arm.start.grab', 'Play Grab', 'grab', g0),
		{ id: 'arm.start.onstage', label: 'Signal On Stage 1', group: g0, type: 'signal', name: 'onStage:1' }
	];
	for (let c = 1; c <= o.carts; c++) {
		const g = `Cart ${c}`;
		const p = `arm.c${c}`;
		const more = c < o.carts;
		const fill: Step[] = [{ id: `${p}.fill.wait`, label: 'Wait Filled', group: g, type: 'waitFor', name: `filled:${c}` }];
		if (more && o.chainGrab) fill.push(play(`${p}.fill.withdrawgrab`, 'Play Withdraw And Grab', 'withdrawGrab', g));
		else {
			fill.push(play(`${p}.fill.withdraw`, 'Play Withdraw', 'withdraw', g));
			if (more) fill.push(play(`${p}.fill.grab`, 'Play Grab', 'grab', g));
		}
		const skip: Step[] = [
			{ id: `${p}.skip.wait`, label: 'Wait Clear', group: g, type: 'waitFor', name: `clear:${c}` },
			play(`${p}.skip.fail`, 'Play Fail', 'fail', g),
			...(more ? [play(`${p}.skip.grab`, 'Play Grab', 'grab', g)] : [])
		];
		arm.push(
			{ id: `${p}.wait`, label: 'Wait Decided', group: g, type: 'waitFor', name: `decided:${c}` },
			{ id: `${p}.decision`, label: 'Fill Or Skip', group: g, type: 'ifDecision', cart: c, fill, skip },
			...(more ? [{ id: `${p}.onstage`, label: `Signal On Stage ${c + 1}`, group: g, type: 'signal', name: `onStage:${c + 1}` } as Step] : [])
		);
	}

	const zones: ZoneBox[] = [
		{ name: 'stage', min: { x: 285, y: 115, z: 0 }, max: { x: 335, y: 165, z: 125 } },
		{ name: 'scan', min: { x: 340, y: 130, z: 0 }, max: { x: 360, y: 150, z: 125 } },
		{ name: 'calibrator', min: { x: PY.cal.x - 12, y: PY.cal.y - 15, z: 0 }, max: { x: PY.cal.x + 15, y: PY.cal.y + 5, z: 100 } },
		{ name: 'tube', min: { x: 0, y: 271, z: 0 }, max: { x: 127.7, y: 356.5, z: 115 } },
		{ name: 'tiprack', min: { x: 132.5, y: 271, z: 0 }, max: { x: 260.26, y: 356.5, z: 75 } },
		{ name: 'trash', min: { x: 265, y: 271, z: 0 }, max: { x: 420, y: 360, z: 90 } }
	];

	const program: StepProgram = {
		schema: STEP_PROGRAM_SCHEMA,
		meta: {
			name: o.name,
			kind: 'arm-wax-line',
			fluid: o.fluid,
			carts: o.carts,
			compiledAt: '2026-12-04T00:00:00.000Z',
			compiledBy: 'vector-builder',
			compilerVersion: 'vector-builder/0.1.0',
			inputs: { note: 'Hand-written vector program (STEP-PROGRAM-1 §12); PLACEHOLDER cart, scan and flow numbers.' }
		},
		robot: { id: 'robot-vector', name: 'OT-2 Vector', slot: 'B14' },
		setup: {
			pipette: { name: 'p20_single_gen2', mount: 'right' },
			labware: [
				{ role: 'tiprack', slot: '11', loadName: 'cosmasanddamian_96_tiprack_20ul', definition: tiprackDefinition(), offset: { ...tipOff } },
				{ role: 'tuberack', slot: '10', loadName: 'cosmas_and_damian_drybath_tuberack', definition: tuberackDefinition(), offset: { ...tubeOff } }
			],
			maxPerAspiration: PY.maxPerAspiration,
			tipCapacity: PY.tipCapacity,
			firstTipIndex: o.firstTipIndex,
			tipIndexExact: o.tipIndexExact,
			tiprackRefilled: o.tiprackRefilled,
			tipsInRack: 96,
			sourceVolume,
			tubeModel
		},
		zones,
		liftedZ: PLACE.liftedZ,
		bounds: { min: { ...PLACE.bounds.min }, max: { ...PLACE.bounds.max } },
		tracks: { ot2, arm },
		safeStop: [
			{ id: 'stop.lift1', label: 'Lift', group: 'Safe Stop', type: 'lift' },
			{ id: 'stop.tube', label: 'Move To Tube Top', group: 'Safe Stop', type: 'moveToWell', labware: 'tuberack', well: 'A3', origin: 'top', offset: { x: 0, y: 0, z: 0 } },
			{ id: 'stop.blowout', label: 'Blow Out', group: 'Safe Stop', type: 'blowOut', labware: 'tuberack', well: 'A3', flowRate: FLOW.blowOut, draw: wax },
			{ id: 'stop.lift2', label: 'Lift', group: 'Safe Stop', type: 'lift' },
			{ id: 'stop.droptip', label: 'Drop Tip', group: 'Safe Stop', type: 'dropTip' },
			{ id: 'stop.home', label: 'Home', group: 'Safe Stop', type: 'home' }
		],
		runner: { lookahead: 1, armPiUrl: PLACE.armPiUrl, armLinkLostMs: 3000 }
	};
	if (o.liftMode === 'safeHeight') applySafeHeight(program, PLACE.safeTravelZ);
	return program;
}

/**
 * Safe Travel Height (spec §6.6) the way the compiler is meant to place it: a
 * lift gets toZ only when neither it nor any OT-2 step up to the next lift can
 * run while an arm play does (happens-before over every path).
 */
export function applySafeHeight(program: StepProgram, safeTravelZ: number): void {
	const g = buildHbGraph(program.tracks);
	const armIdx = g.nodes.filter((n) => n.kind === 'step' && (n.step.type === 'playArm' || n.step.type === 'fire' || n.step.type === 'conveyor')).map((n) => n.idx);
	const clashes = (stepId: string) => (g.byStepId.get(stepId) ?? []).some((i) => armIdx.some((a) => concurrent(g, a, i)));
	const visit = (steps: Step[]) => {
		for (let i = 0; i < steps.length; i++) {
			const s = steps[i];
			if (s.type === 'ifDecision') {
				visit(s.fill);
				visit(s.skip);
				continue;
			}
			if (s.type !== 'lift') continue;
			// the lift and the steps that travel at its height (up to the next lift or branch)
			const span: Step[] = [s];
			for (let j = i + 1; j < steps.length && steps[j].type !== 'lift' && steps[j].type !== 'ifDecision'; j++) span.push(steps[j]);
			if (!span.some((x) => clashes(x.id))) s.toZ = safeTravelZ;
		}
	};
	visit(program.tracks.ot2);
}

// ── the vectors ─────────────────────────────────────────────────────────────

export interface Vector {
	about: string;
	program: StepProgram;
	scenario: SimScenario;
	expected: SimResult;
}

const base: Omit<VectorProgramOptions, 'name' | 'carts'> = {
	fluid: 'wax',
	liftMode: 'home',
	chainGrab: true,
	finalHome: true,
	scanSource: 'ot2-scanner',
	rows: ['V'],
	firstTipIndex: 3,
	tipIndexExact: false,
	tiprackRefilled: false
};

const UUID = (n: number) => `0b6f1c2e-5d4a-4e8b-9c3f-7a1d2e3f40${String(n).padStart(2, '0')}`;

export const VECTOR_SPECS: Record<string, { about: string; options: VectorProgramOptions; scenario: SimScenario }> = {
	'wax-1cart-fill': {
		about: '1 cart, wax, all three rows (3 batches, one per row).',
		options: { ...base, name: 'Wax 1 Cart', carts: 1, rows: ['X', 'W', 'V'] },
		scenario: { decisions: { 1: 'fill' }, barcodes: { 1: UUID(1) }, baseline: { x: 1.2, y: 0.8 }, probes: [{ xSteps: 18, ySteps: 22 }], trackerTipIndex: 5 }
	},
	'wax-3cart-fill-skip-fill': {
		about: '3 carts, wax, chainGrab; cart 2 skipped.',
		options: { ...base, name: 'Wax 3 Carts', carts: 3 },
		scenario: { decisions: { 1: 'fill', 2: 'skip', 3: 'fill' }, barcodes: { 1: UUID(1), 2: UUID(2), 3: UUID(3) }, baseline: { x: 1.2, y: 0.8 }, probes: [{ xSteps: 18, ySteps: 22 }], trackerTipIndex: 5 }
	},
	'dry-2cart': {
		about: '2 carts, dry (the rehearsal: same moves, nothing drawn), arm-chute scanner, no chainGrab.',
		options: { ...base, name: 'Dry 2 Carts', carts: 2, fluid: 'dry', chainGrab: false, scanSource: 'arm-chute' },
		scenario: { decisions: { 1: 'fill', 2: 'fill' }, barcodes: { 1: UUID(1), 2: UUID(2) }, baseline: { x: 1.2, y: 0.8 }, probes: [{ xSteps: 18, ySteps: 22 }], trackerTipIndex: 0 }
	},
	'probe-retry': {
		about: 'The first tip is rejected (adjust -4.6 over the 4 mm limit): drop, next tip, probe again OK.',
		options: { ...base, name: 'Probe Retry', carts: 1 },
		scenario: { decisions: { 1: 'fill' }, barcodes: { 1: UUID(1) }, baseline: { x: -0.5, y: 0.3 }, probes: [{ xSteps: 40, ySteps: 20 }, { xSteps: 15, ySteps: 20 }], trackerTipIndex: 5 }
	},
	'probe-no-tip': {
		about: 'No limit reached on the first probe: hover at the calibrator (No Tip Detected), Resume re-probes OK.',
		options: { ...base, name: 'Probe No Tip', carts: 1 },
		scenario: { decisions: { 1: 'fill' }, barcodes: { 1: UUID(1) }, baseline: { x: 1.2, y: 0.8 }, probes: [{ xSteps: null, ySteps: null }, { xSteps: 18, ySteps: 22 }], trackerTipIndex: 5 }
	},
	'safe-height': {
		about: '2 carts, wax, Safe Travel Height where no arm play can run alongside.',
		options: { ...base, name: 'Safe Height', carts: 2, liftMode: 'safeHeight' },
		scenario: { decisions: { 1: 'fill', 2: 'fill' }, barcodes: { 1: UUID(1), 2: UUID(2) }, baseline: { x: 1.2, y: 0.8 }, probes: [{ xSteps: 18, ySteps: 22 }], trackerTipIndex: 5 }
	}
};

export function buildVector(name: string): Vector {
	const spec = VECTOR_SPECS[name];
	const program = buildVectorProgram(spec.options);
	return { about: spec.about, program, scenario: spec.scenario, expected: simulate(program, spec.scenario) };
}

export function buildAllVectors(): Record<string, Vector> {
	return Object.fromEntries(Object.keys(VECTOR_SPECS).map((n) => [n, buildVector(n)]));
}
