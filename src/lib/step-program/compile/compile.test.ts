/**
 * Unit tests of the Step Program compiler (STEP-PROGRAM-1 §6) on synthetic
 * inputs: batching, hole order with channels, safe-height lifts, the chained
 * grab, Dry fluid, the signals, ids and recording names.
 */
import { describe, expect, it } from 'vitest';
import { compileArmWaxLine, COMPILER_VERSION, type CompileInputs } from './index';
import { channelRows, fillHoles, planBatches, planTrips } from './plan';
import { FAKE_ARM } from './test-support/golden';
import { LIFTED_Z_MM } from './constants';
import type { CompileOptions, IfDecisionStep, LiftStep, PlayArmStep, Step, StepProgram } from '../types';
import { OT2_ONLY, ARM_ONLY, STEP_PROGRAM_SCHEMA } from '../types';
import { checkProgram } from '../check';

const COLS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];
const ROWS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
const TIPRACK = {
	parameters: { loadName: 'cosmasanddamian_96_tiprack_20ul', isTiprack: true, tipLength: 38 },
	cornerOffsetFromSlot: { x: 0, y: 0, z: 0 },
	dimensions: { xDimension: 127.76, yDimension: 85.48, zDimension: 67.28 },
	ordering: COLS.map((c) => ROWS.map((r) => `${r}${c}`)),
	wells: Object.fromEntries(COLS.flatMap((c, ci) => ROWS.map((r, ri) => [`${r}${c}`, { depth: 45.66, x: 14.38 + ci * 9, y: 74.24 - ri * 9, z: 21.62, shape: 'circular', diameter: 5 }])))
};
const TUBERACK = {
	parameters: { loadName: 'cosmas_and_damian_drybath_tuberack' },
	cornerOffsetFromSlot: { x: 0, y: 0, z: 0 },
	dimensions: { xDimension: 127.7, yDimension: 85.48, zDimension: 108 },
	ordering: [['A3']],
	wells: { A3: { depth: 38.6, x: 64.5, y: 73, z: 67.25, shape: 'circular', diameter: 10, totalLiquidVolume: 2000 } }
};

function inputs(over: Partial<CompileInputs> = {}): CompileInputs {
	return {
		robot: { id: 'r1', name: 'Robot 3 B07', slot: 'B07' },
		cart: { x: 200.281, y: 230.847, z: 86.3, rotationDeg: 90, holeOffsets: Array.from({ length: 12 }, (_, i) => ({ dx: 0, dy: 0, dz: i === 8 ? 0.1 : 0 })) },
		scan: { x: 220.181, y: 248.047, z: 167.75 },
		dispenseDepth: 0,
		channels: { c: false, b: false, a: true },
		gateVolumes: { g1: 1.6, g2: 1.6, g3: 1.6, g4: 1.6 },
		calibrator: { x: 59, y: 204, zCal: 26, maxTipAdjust: 10, minTipClearance: 1.5 },
		useTipCalibration: true,
		aspirateRemainder: 11.5,
		tiprack: { loadName: 'cosmasanddamian_96_tiprack_20ul', definition: TIPRACK, offset: { x: 0, y: 5, z: 0 } },
		tuberack: { loadName: 'cosmas_and_damian_drybath_tuberack', definition: TUBERACK, offset: { x: -2.5, y: 0, z: 7.75 } },
		tip: { firstTipIndex: 16, exact: false, refilled: false },
		arm: FAKE_ARM,
		sources: { 'cart.x': 'arm_wax_fill_calibrations.cartLocation.x' },
		...over
	};
}

function options(over: Partial<CompileOptions> = {}): CompileOptions {
	return { carts: 3, fluid: 'wax', liftMode: 'home', finalHome: true, chainGrab: true, scanSource: 'ot2-scanner', lookahead: 1, ...over };
}

const CTX = { compiledAt: '2026-12-04T12:00:00.000Z', compiledBy: 'tester', name: 'Test Program' };
/** Every program a test compiles must pass the safety check with zero errors. */
function expectChecked(p: StepProgram): StepProgram {
	const r = checkProgram(p, { checkedAt: CTX.compiledAt });
	expect(r.errors, `${p.meta.carts} carts ${p.meta.fluid} ${JSON.stringify(p.meta.inputs.options)}`).toEqual([]);
	return p;
}
const compile = (i: Partial<CompileInputs> = {}, o: Partial<CompileOptions> = {}, ctx = CTX) => expectChecked(compileArmWaxLine(inputs(i), options(o), ctx));

/** Every step, branches included, in program order (fill branch before skip). */
function flat(steps: Step[]): Step[] {
	return steps.flatMap((s) => (s.type === 'ifDecision' ? [s, ...flat(s.fill), ...flat(s.skip)] : [s]));
}
/** One path through a track for the given decisions. */
function path(steps: Step[], d: Record<number, 'fill' | 'skip'>): Step[] {
	return steps.flatMap((s) => (s.type === 'ifDecision' ? [s, ...path(d[s.cart] === 'skip' ? s.skip : s.fill, d)] : [s]));
}
const all = (p: StepProgram) => [...flat(p.tracks.ot2), ...flat(p.tracks.arm), ...p.safeStop];
const signalsOn = (steps: Step[]) => steps.filter((s) => s.type === 'signal').map((s) => (s as { name: string }).name);
const waitsOn = (steps: Step[]) => steps.filter((s) => s.type === 'waitFor').map((s) => (s as { name: string }).name);
const TITLE_CASE = /^([A-Z0-9][^\s]*)( [A-Z0-9+][^\s]*)*$/;

describe('plan (the .py planning)', () => {
	it('channel_rows: C → X, B → W, A → V in fill order; none ticked means all three', () => {
		expect(channelRows({ c: false, b: false, a: true })).toEqual(['V']);
		expect(channelRows({ c: true, b: false, a: true })).toEqual(['X', 'V']);
		expect(channelRows({ c: false, b: false, a: false })).toEqual(['X', 'W', 'V']);
	});

	it('hole order with channels: row by row, gate 4 → 1, only the ticked rows', () => {
		const holes = fillHoles(inputs().cart, { c: false, b: true, a: true }, { g1: 1.8, g2: 2.2, g3: 2.2, g4: 2.2 });
		expect(holes.map((h) => h.name)).toEqual(['W2', 'W4', 'W6', 'W8', 'V2', 'V4', 'V6', 'V8']);
		expect(holes.map((h) => h.volume)).toEqual([2.2, 2.2, 2.2, 1.8, 2.2, 2.2, 2.2, 1.8]);
		// stage_targets at 90°: gates run toward −y, rows toward +x; V2 carries its +0.1 mm z correction.
		const v2 = holes.find((h) => h.name === 'V2')!;
		expect(v2).toMatchObject({ x: 218.281, y: 230.847, z: 86.4, index: 8 });
		expect(holes.find((h) => h.name === 'W8')!).toMatchObject({ x: 209.281, y: 212.847 });
	});

	it('plan_batches: a batch never crosses a row and never exceeds 20 − remainder', () => {
		const holes = fillHoles(inputs().cart, { c: true, b: true, a: true }, { g1: 3, g2: 3, g3: 3, g4: 3 });
		const b = planBatches(holes, 11.5); // 8.5 usable: two holes of 3 µL per trip
		expect(b.map((x) => x.holes.map((h) => h.name))).toEqual([
			['X2', 'X4'],
			['X6', 'X8'],
			['W2', 'W4'],
			['W6', 'W8'],
			['V2', 'V4'],
			['V6', 'V8']
		]);
		expect(b.every((x) => x.volume === 6)).toBe(true);
		const rows = planBatches(fillHoles(inputs().cart, { c: true, b: true, a: true }, { g1: 1.8, g2: 2.2, g3: 2.2, g4: 2.2 }), 11.5);
		expect(rows.map((x) => x.holes.length)).toEqual([4, 4, 4]); // 8.4 µL ≤ 8.5: one trip per row
		expect(() => planBatches(holes, 18)).toThrow(/Needs More Than 2 µL/);
	});

	it('planTrips 2: two whole rows share a trip and hold back what is left of 20 µL; split rows never pair', () => {
		const rows = fillHoles(inputs().cart, { c: true, b: true, a: true }, { g1: 1.8, g2: 2.2, g3: 2.2, g4: 2.2 });
		const t = planTrips(rows, 11.5, 2);
		expect(t.map((x) => x.holes.length)).toEqual([8, 4]); // X+W, then V
		expect(t[0].volume).toBeCloseTo(16.8, 9);
		expect(t[0].remainder).toBe(3.2);
		expect(t[1].remainder).toBe(11.5);
		expect(t[0].volume + t[0].remainder).toBeCloseTo(20, 9);
		expect(planTrips(rows, 11.5, 1)).toEqual(planBatches(rows, 11.5));
		// Rows of 3 µL × 4 = 12 µL never fit two to a trip (24 µL); rows split over trips never pair either.
		const big = fillHoles(inputs().cart, { c: true, b: true, a: true }, { g1: 3, g2: 3, g3: 3, g4: 3 });
		expect(planTrips(big, 11.5, 2)).toEqual(planBatches(big, 11.5));
		// Two rows that would leave under 3 µL in the tip stay one per trip.
		const tight = fillHoles(inputs().cart, { c: true, b: true, a: true }, { g1: 2.2, g2: 2.2, g3: 2.2, g4: 2.2 });
		expect(planTrips(tight, 10, 2)).toEqual(planBatches(tight, 10)); // 8.8 µL rows fit one per trip; two leave 2.4 µL < 3
	});
});

describe('every compiled program passes the safety check with zero errors', () => {
	const channelSets: CompileInputs['channels'][] = [
		{ c: false, b: false, a: true },
		{ c: true, b: false, a: false },
		{ c: true, b: true, a: false },
		{ c: false, b: false, a: false } // all three
	];
	for (const carts of [1, 2, 3, 24]) {
		for (const fluid of ['wax', 'dry'] as const) {
			for (const chainGrab of [true, false]) {
				it(`${carts} carts, ${fluid}, chainGrab ${chainGrab ? 'on' : 'off'}`, () => {
					compile({}, { carts, fluid, chainGrab });
				});
			}
		}
		it(`${carts} carts, safe height`, () => {
			compile({}, { carts, liftMode: 'safeHeight', safeTravelZ: 140 });
			compile({}, { carts, liftMode: 'safeHeight', safeTravelZ: 140, fluid: 'dry', chainGrab: false });
		});
	}
	channelSets.forEach((channels) => {
		it(`channels ${JSON.stringify(channels)}, wax and dry`, () => {
			compile({ channels, gateVolumes: { g1: 1.8, g2: 2.2, g3: 2.2, g4: 2.2 } }, { carts: 2 });
			compile({ channels, gateVolumes: { g1: 3, g2: 3, g3: 3, g4: 3 } }, { carts: 2, fluid: 'dry', chainGrab: false });
		});
	});
	it('arm-chute scanner, no final home, tip calibration off', () => {
		compile({ useTipCalibration: false }, { scanSource: 'arm-chute', finalHome: false });
	});
});

describe('compileArmWaxLine', () => {
	it('is a well-formed program: schema, unique ids, steps on their own track, Title Case labels', () => {
		const p = compile();
		expect(p.schema).toBe(STEP_PROGRAM_SCHEMA);
		expect(p.meta).toMatchObject({ kind: 'arm-wax-line', fluid: 'wax', carts: 3, compiledAt: CTX.compiledAt, compiledBy: 'tester', compilerVersion: COMPILER_VERSION });
		const ids = all(p).map((s) => s.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const s of flat(p.tracks.ot2)) expect(ARM_ONLY).not.toContain(s.type);
		for (const s of flat(p.tracks.arm)) expect(OT2_ONLY).not.toContain(s.type);
		for (const s of all(p)) expect(s.label, s.id).toMatch(TITLE_CASE);
		for (const s of all(p)) expect(s.label, s.id).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);
	});

	it('setup: p20 right, both racks with their offsets, source volume and tube model as the .py computes', () => {
		const p = compile();
		expect(p.setup.pipette).toEqual({ name: 'p20_single_gen2', mount: 'right' });
		expect(p.setup.labware.map((l) => [l.role, l.slot, l.offset])).toEqual([
			['tiprack', '11', { x: 0, y: 5, z: 0 }],
			['tuberack', '10', { x: -2.5, y: 0, z: 7.75 }]
		]);
		expect(p.setup.sourceVolume).toBeCloseTo(50 + 3 * 6.4, 9); // dead volume + carts × cart volume
		// A3: z 67.25, depth 38.6, slot 10 at z 0, + the rack's z offset.
		expect(p.setup.tubeModel.rimZ).toBeCloseTo(105.85 + 7.75, 9);
		expect(p.setup.tubeModel.bottomZ).toBeCloseTo(67.25 + 7.75, 9);
		expect(p.setup.tubeModel).toMatchObject({ well: 'A3', coverMm: 2, maxDepthBelowRim: 50.25, minTipClearance: 1.5, deadVolume: 50 });
		expect(p.setup.tubeModel.table[0]).toEqual([50, 3.8]);
		expect(p.setup).toMatchObject({ maxPerAspiration: 20, tipCapacity: 21, firstTipIndex: 16, tipIndexExact: false, tiprackRefilled: false, tipsInRack: 96 });
	});

	it('Start-Up mirrors the .py less its start home: lift, pick up, probe, calibrated, then park_for(1)', () => {
		const p = compile();
		const start = p.tracks.ot2.filter((s) => s.group === 'Start-Up').map((s) => s.type + (s.type === 'signal' ? ':' + s.name : '') + (s.type === 'delay' ? ':' + s.seconds : ''));
		expect(p.tracks.ot2[0]).toMatchObject({ id: 'ot2.start.lift', type: 'lift' });
		expect(p.tracks.ot2.some((s) => s.id === 'ot2.start.home')).toBe(false);
		expect(start).toEqual([
			'lift',
			'pickUpTip',
			'probeTip',
			'signal:calibrated',
			'lift',
			'moveToWell',
			'aspirate',
			'delay:2',
			'moveToWell',
			'delay:3',
			'touchTip',
			'dispenseToWell',
			'park'
		]);
		const asp = p.tracks.ot2.find((s) => s.id === 'ot2.start.park.aspirate')!;
		expect(asp).toMatchObject({ volume: 6.4 + 11.5, flowRate: 7.56, well: 'A3', depth: 'tubeModel', draw: true });
		expect(p.tracks.ot2.find((s) => s.type === 'probeTip')).toMatchObject({ calibrator: { x: 59, y: 204, z: 26 }, maxAdjust: 10, retryWithFreshTip: true, enabled: true });
	});

	it('rowsPerTrip 2: two trips a cart (X+W, then V), a safe lift + arrive between the rows, aspirates sized per trip', () => {
		const gates = { g1: 1.8, g2: 2.2, g3: 2.2, g4: 2.2 };
		const p = compile({ gateVolumes: gates, channels: { c: true, b: true, a: true } }, { carts: 2, liftMode: 'safeHeight', safeTravelZ: 140, rowsPerTrip: 2 });
		const fill = (p.tracks.ot2.find((s) => s.id === 'ot2.c1.decide') as IfDecisionStep).fill;
		const asp = flat(p.tracks.ot2).filter((s) => s.type === 'aspirate').map((s) => [s.id, Math.round((s as { volume: number }).volume * 1000) / 1000]);
		expect(asp).toEqual([
			['ot2.start.park.aspirate', 20], // the first trip: 16.8 + 3.2
			['ot2.c1.fill.b2.aspirate', 19.9], // row V: 8.4 + 11.5
			['ot2.c1.fill.park.aspirate', 20], // cart 2's first trip
			['ot2.c2.fill.b2.aspirate', 19.9]
		]);
		const b1 = fill.filter((s) => s.id.startsWith('ot2.c1.fill.b1.')).map((s) => s.id.replace('ot2.c1.fill.b1.', ''));
		// Row W starts with a safe lift and a planned arrive, like a batch's first hole.
		expect(b1.slice(b1.indexOf('h4.dispense') + 1, b1.indexOf('h5.down'))).toEqual(['h5.lift', 'h5.arrive', 'h5.delay-arriveSettle']);
		expect((fill.find((s) => s.id === 'ot2.c1.fill.b1.h5.lift') as LiftStep).toZ).toBe(140);
		expect(fill.some((s) => s.id.startsWith('ot2.c1.fill.b3'))).toBe(false);
	});

	it('a cart: scan at the nozzle height minus the tip length, then a fill that arrives, hops and dispenses at 0.325×', () => {
		const p = compile();
		const scan = p.tracks.ot2.find((s) => s.id === 'ot2.c1.scan.move')!;
		expect(scan).toMatchObject({ type: 'move', to: { x: 220.181, y: 248.047, z: 129.75 }, direct: false, zone: 'scan' });
		expect((scan as { applyAdjust?: boolean }).applyAdjust).toBeFalsy();
		const fill = (p.tracks.ot2.find((s) => s.id === 'ot2.c1.decide') as IfDecisionStep).fill.filter((s) => s.id.startsWith('ot2.c1.fill.b'));
		const moves = fill.filter((s) => s.type === 'move' || s.type === 'lift' || s.type === 'dispense').map((s) => (s.type === 'move' ? `${s.direct ? 'direct' : 'planned'} ${s.to.z}` : s.type === 'dispense' ? `dispense ${s.hole} ${s.volume}@${s.flowRate}` : 'lift'));
		expect(moves).toEqual([
			'lift', // §14.6: the scan position → the settle point
			'lift',
			'planned 91.4', // V2 has dz +0.1
			'direct 86.4',
			'dispense V2 1.6@2.457',
			'direct 91.4', // rise straight up over V2 (its own hole + 5), then hop across: Z never climbs while X/Y move
			'direct 91.3',
			'direct 86.3',
			'dispense V4 1.6@2.457',
			'direct 91.3',
			'direct 91.3',
			'direct 86.3',
			'dispense V6 1.6@2.457',
			'direct 91.3',
			'direct 91.3',
			'direct 86.3',
			'dispense V8 1.6@2.457',
			'lift'
		]);
		// Each rise is straight up over the hole just filled; each hop holds or drops Z.
		const seq = fill.filter((s) => s.type === 'move') as { id: string; to: { x: number; y: number; z: number } }[];
		for (let i = 1; i < seq.length; i++) {
			if (seq[i].id.endsWith('.rise')) {
				expect({ x: seq[i].to.x, y: seq[i].to.y }).toEqual({ x: seq[i - 1].to.x, y: seq[i - 1].to.y });
				expect(seq[i + 1].id.endsWith('.hop')).toBe(true);
				expect(seq[i + 1].to.z).toBeLessThanOrEqual(seq[i].to.z);
			}
		}
		for (const s of fill.filter((s) => s.type === 'move')) expect(s).toMatchObject({ applyAdjust: true, zone: 'stage' });
		expect(fill.filter((s) => s.type === 'delay').map((s) => s.id)).toContain('ot2.c1.fill.b1.h9.delay-arriveSettle');
	});

	it('hop and descent heights are sent unrounded, as the .py sends tz + 5 and tz + well_z_depth', () => {
		const p = compile({ cart: { ...inputs().cart, z: 86.301 }, dispenseDepth: 0.7004 }, { carts: 1 });
		const fill = (p.tracks.ot2.find((s) => s.id === 'ot2.c1.decide') as IfDecisionStep).fill;
		const z = (id: string) => (fill.find((s) => s.id === id) as { to: { z: number } }).to.z;
		expect(z('ot2.c1.fill.b1.h11.hop')).toBe(86.301 + 5);
		expect(z('ot2.c1.fill.b1.h11.down')).toBe(86.301 - 0.7004);
	});

	it('a row change inside a batch re-arrives with a lift; later batches aspirate first', () => {
		const p = compile({ channels: { c: true, b: true, a: false }, gateVolumes: { g1: 1, g2: 1, g3: 1, g4: 1 } }, { carts: 1 });
		// 8 µL usable after 11.5: rows X and W (4 µL each) would fit one trip, but a batch never crosses a row.
		const fill = (p.tracks.ot2.find((s) => s.id === 'ot2.c1.decide') as IfDecisionStep).fill;
		expect(fill.filter((s) => s.type === 'aspirate').map((s) => s.id)).toEqual(['ot2.c1.fill.b2.aspirate']);
		expect(fill.filter((s) => s.type === 'move' && !s.direct).map((s) => s.id)).toEqual(['ot2.c1.fill.b1.h1.arrive', 'ot2.c1.fill.b2.h5.arrive']);
		expect(fill.filter((s) => s.type === 'blowOut').map((s) => s.id)).toEqual(['ot2.c1.fill.b1.blowout', 'ot2.c1.fill.b2.blowout']);
		// 'filled' follows the LAST batch's lift, before its blow-out.
		const ids = fill.map((s) => s.id);
		expect(ids.indexOf('ot2.c1.fill.filled')).toBe(ids.indexOf('ot2.c1.fill.b2.lift') + 1);
		expect(ids.indexOf('ot2.c1.fill.b2.blowout')).toBe(ids.indexOf('ot2.c1.fill.filled') + 1);
	});

	it('signals: named per §6.1/§6.2, each emitted once on every path, every wait matched on the other track', () => {
		const p = compile();
		for (const d of [
			{ 1: 'fill', 2: 'fill', 3: 'fill' },
			{ 1: 'skip', 2: 'fill', 3: 'skip' },
			{ 1: 'skip', 2: 'skip', 3: 'skip' }
		] as Record<number, 'fill' | 'skip'>[]) {
			const ot2 = path(p.tracks.ot2, d);
			const arm = path(p.tracks.arm, d);
			const sOt2 = signalsOn(ot2);
			const sArm = signalsOn(arm);
			expect(sOt2).toEqual(['calibrated', 'decided:1', d[1] === 'fill' ? 'filled:1' : null, 'clear:1', 'decided:2', d[2] === 'fill' ? 'filled:2' : null, 'clear:2', 'decided:3', d[3] === 'fill' ? 'filled:3' : null, 'clear:3', 'done'].filter(Boolean));
			expect(sArm).toEqual(['onStage:1', 'onStage:2', 'onStage:3']);
			for (const w of waitsOn(ot2)) expect(sArm).toContain(w);
			for (const w of waitsOn(arm)) expect(sOt2).toContain(w);
			expect(new Set([...sOt2, ...sArm]).size).toBe(sOt2.length + sArm.length);
		}
	});

	it('§14.6: the fill branch lifts from the scan position before the first settle (wax); dry needs no extra lift', () => {
		const fill = (p: StepProgram) => (p.tracks.ot2.find((s) => s.id === 'ot2.c1.decide') as IfDecisionStep).fill;
		expect(fill(compile()).slice(0, 2).map((s) => [s.id, s.type])).toEqual([
			['ot2.c1.fill.b1.settle.lift', 'lift'],
			['ot2.c1.fill.b1.settle.top', 'moveToWell']
		]);
		expect(fill(compile({}, { fluid: 'dry' })).slice(0, 2).map((s) => [s.id, s.type])).toEqual([
			['ot2.c1.fill.b1.h9.lift', 'lift'],
			['ot2.c1.fill.b1.h9.arrive', 'move']
		]);
	});

	it('the skip branch: outcome, lift, tube top, clear, park with the batch still in the tip', () => {
		const p = compile();
		const skip = (p.tracks.ot2.find((s) => s.id === 'ot2.c2.decide') as IfDecisionStep).skip;
		expect(skip.map((s) => s.type + (s.type === 'signal' ? ':' + s.name : ''))).toEqual(['cartOutcome', 'lift', 'moveToWell', 'signal:clear:2', 'park']);
		const fillPark = (p.tracks.ot2.find((s) => s.id === 'ot2.c3.decide') as IfDecisionStep).fill;
		// After the last cart nothing is aspirated: lift, tube, clear, park.
		expect(fillPark.slice(-4).map((s) => s.type)).toEqual(['lift', 'moveToWell', 'signal', 'park']);
	});

	it('Wind-Down mirrors finish(): blow-out only when the last cart was skipped, drop, home, done', () => {
		const p = compile();
		const end = p.tracks.ot2.filter((s) => s.group === 'Wind-Down');
		expect(end.map((s) => s.type)).toEqual(['lift', 'moveToWell', 'ifDecision', 'lift', 'dropTip', 'home', 'signal']);
		const held = end[2] as IfDecisionStep;
		expect(held.cart).toBe(3);
		expect(held.fill).toEqual([]);
		expect(held.skip.map((s) => s.type)).toEqual(['blowOut']);
		expect(compile({}, { finalHome: false }).tracks.ot2.filter((s) => s.group === 'Wind-Down').map((s) => s.type)).not.toContain('home');
		expect(p.safeStop.map((s) => s.type)).toEqual(['lift', 'moveToWell', 'blowOut', 'lift', 'dropTip', 'home']);
	});

	it('every touch tip carries the program speed and radius: 60 mm/s and 1 by default, else the options', () => {
		const touches = (p: StepProgram) => {
			const out: Step[] = [];
			const visit = (steps: Step[]) => {
				for (const s of steps) {
					if (s.type === 'touchTip') out.push(s);
					if (s.type === 'ifDecision') {
						visit(s.fill);
						visit(s.skip);
					}
				}
			};
			visit(p.tracks.ot2);
			return out;
		};
		const dflt = touches(compile());
		expect(dflt.length).toBeGreaterThan(1);
		for (const t of dflt) expect(t).toMatchObject({ speed: 60, radius: 1 });
		for (const t of touches(compile({}, { touchTipSpeed: 40, touchTipRadius: 0.8 }))) expect(t).toMatchObject({ speed: 40, radius: 0.8 });
		expect(() => compile({}, { touchTipSpeed: 81 })).toThrow('Touch Tip Speed Must Be 1 To 80');
		expect(() => compile({}, { touchTipRadius: 0.05 })).toThrow('Touch Tip Radius Must Be 0.1 To 1');
	});

	it('Dry fluid: the same moves, draw:false everywhere, no settle ritual, delays or blow-outs (the .py wax=False)', () => {
		const p = compile({}, { fluid: 'dry' });
		const steps = all(p);
		for (const s of steps) if ('draw' in s) expect(s.draw, s.id).toBe(false);
		expect(steps.filter((s) => s.type === 'blowOut' || s.type === 'dispenseToWell' || s.type === 'touchTip')).toEqual([]);
		expect(steps.filter((s) => s.type === 'delay').every((s) => s.id.endsWith('delay-arriveSettle'))).toBe(true);
		// The aspirate points and every hole are still visited.
		const wet = compile();
		const moves = (q: StepProgram) => flat(q.tracks.ot2).filter((s) => s.type === 'move' || s.type === 'aspirate' || s.type === 'park').map((s) => s.id);
		expect(moves(p)).toEqual(moves(wet));
		expect(p.setup.pipette.name).toBe('p20_single_gen2');
	});

	it('delays: defaults per §6.5, overridden by key, each its own step with the key in its id', () => {
		const d = (q: StepProgram) => flat(q.tracks.ot2).filter((s) => s.type === 'delay') as { id: string; seconds: number }[];
		const base = d(compile());
		expect(base.find((s) => s.id.endsWith('delay-arriveSettle'))!.seconds).toBe(0.3);
		expect(base.find((s) => s.id.endsWith('delay-afterAspirate'))!.seconds).toBe(2);
		expect(base.find((s) => s.id.endsWith('delay-settle'))!.seconds).toBe(3);
		const fast = d(compile({}, { delays: { settle: 1.5, arriveSettle: 0 } }));
		expect(new Set(fast.filter((s) => s.id.endsWith('delay-settle')).map((s) => s.seconds))).toEqual(new Set([1.5]));
		expect(new Set(fast.filter((s) => s.id.endsWith('delay-arriveSettle')).map((s) => s.seconds))).toEqual(new Set([0]));
		expect(() => compile({}, { delays: { nap: 1 } })).toThrow(/Unknown Delay nap/);
		expect(() => compile({}, { delays: { settle: -1 } })).toThrow();
	});

	describe('Safe Travel Height (§6.6)', () => {
		const lifts = (q: StepProgram) => flat(q.tracks.ot2).filter((s) => s.type === 'lift') as LiftStep[];

		it("'home' (the default) leaves every lift a full Z home", () => {
			expect(lifts(compile()).every((l) => l.toZ === undefined)).toBe(true);
		});

		it('only lifts no arm play can overlap get toZ; the rest stay a full home', () => {
			const p = compile({}, { liftMode: 'safeHeight', safeTravelZ: 140 });
			const raised = lifts(p).filter((l) => l.toZ !== undefined);
			const full = lifts(p).filter((l) => l.toZ === undefined);
			for (const l of raised) expect(l.toZ).toBe(140);
			expect(raised.map((l) => l.id)).toContain('ot2.c2.scan.lift');
			expect(raised.map((l) => l.id)).toContain('ot2.c2.fill.b1.h9.lift');
			expect(raised.map((l) => l.id)).toContain('ot2.c2.skip.park.lift');
			// Concurrent with the grab, the withdraw or the last play, or followed by 'filled':
			expect(full.map((l) => l.id).sort()).toEqual(
				// ot2.start.lift: no home before it (2026-12-08), so the position is unknown and it lifts to Z home.
				['ot2.start.lift', 'ot2.start.park.lift', 'ot2.c1.fill.b1.lift', 'ot2.c1.fill.park.lift', 'ot2.c2.fill.b1.lift', 'ot2.c2.fill.park.lift', 'ot2.c3.fill.b1.lift', 'ot2.c3.fill.park.lift', 'ot2.end.lift', 'ot2.end.lift-drop'].sort()
			);
			expect(p.safeStop.filter((s) => s.type === 'lift').every((l) => (l as LiftStep).toZ === undefined)).toBe(true);
		});

		it('every lift between a waitFor onStage:i and the next arm signal stays inside the arm-quiet window', () => {
			const p = compile({}, { liftMode: 'safeHeight', safeTravelZ: 140 });
			for (const d of [{ 1: 'fill', 2: 'skip', 3: 'fill' }, { 1: 'skip', 2: 'fill', 3: 'skip' }] as Record<number, 'fill' | 'skip'>[]) {
				let quiet = true; // before 'calibrated' the arm waits
				for (const s of path(p.tracks.ot2, d)) {
					if (s.type === 'signal' && (s.name === 'calibrated' || s.name.startsWith('filled:') || s.name.startsWith('clear:'))) quiet = false;
					if (s.type === 'waitFor' && s.name.startsWith('onStage:')) quiet = true;
					if (s.type === 'lift' && s.toZ !== undefined) expect(quiet, s.id).toBe(true);
				}
			}
		});

		it('needs a Safe Travel Z', () => {
			expect(() => compile({}, { liftMode: 'safeHeight' })).toThrow(/Safe Travel Z/);
		});
	});

	describe('arm track', () => {
		const plays = (steps: Step[]) => steps.filter((s) => s.type === 'playArm') as PlayArmStep[];

		it('chainGrab: the withdraw carries the next grab in one recording; the last cart plays the withdraw alone', () => {
			const p = compile();
			const arm = p.tracks.arm;
			expect(arm.slice(0, 3).map((s) => s.type)).toEqual(['waitFor', 'playArm', 'signal']);
			const c1 = arm.find((s) => s.id === 'arm.c1.decide') as IfDecisionStep;
			expect(c1.fill.map((s) => s.type + (s.type === 'waitFor' ? ':' + s.name : ''))).toEqual(['waitFor:filled:1', 'playArm']);
			expect(plays(c1.fill)[0]).toMatchObject({ label: 'Play Withdraw And Grab', animation: { id: 'withdraw+grab', name: 'Withdraw + Grab' } });
			expect(c1.skip.map((s) => s.type + (s.type === 'waitFor' ? ':' + s.name : ''))).toEqual(['waitFor:clear:1', 'playArm', 'playArm']);
			expect(plays(c1.skip).map((s) => s.label)).toEqual(['Play Fail', 'Play Grab']);
			const c3 = arm.find((s) => s.id === 'arm.c3.decide') as IfDecisionStep;
			expect(plays(c3.fill).map((s) => s.label)).toEqual(['Play Withdraw']);
			expect(plays(c3.skip).map((s) => s.label)).toEqual(['Play Fail']);
			expect(signalsOn(arm)).toEqual(['onStage:1', 'onStage:2', 'onStage:3']);
		});

		it('no chainGrab: withdraw, then the grab once the OT-2 is clear', () => {
			const c1 = compile({}, { chainGrab: false }).tracks.arm.find((s) => s.id === 'arm.c1.decide') as IfDecisionStep;
			expect(c1.fill.map((s) => s.type + (s.type === 'waitFor' ? ':' + s.name : ''))).toEqual(['waitFor:filled:1', 'playArm', 'waitFor:clear:1', 'playArm']);
			expect(plays(c1.fill).map((s) => s.label)).toEqual(['Play Withdraw', 'Play Grab']);
		});

		it('recordings: composed with lead-ins from the previous end pose; the first grab starts at its own first pose', () => {
			const p = compile();
			const g1 = p.tracks.arm.find((s) => s.id === 'arm.start.grab') as PlayArmStep;
			expect(g1.startPose).toEqual(FAKE_ARM.grab.keyframes[0].positions);
			expect(g1.endPose).toEqual(FAKE_ARM.grab.keyframes[1].positions);
			const c1 = p.tracks.arm.find((s) => s.id === 'arm.c1.decide') as IfDecisionStep;
			const chain = plays(c1.fill)[0];
			expect(chain.startPose).toEqual(g1.endPose);
			expect(chain.endPose).toEqual(FAKE_ARM.grab.keyframes[1].positions);
			const [fail, grab] = plays(c1.skip);
			expect(fail.startPose).toEqual(g1.endPose);
			expect(grab.startPose).toEqual(fail.endPose);
			for (const s of plays(flat(p.tracks.arm))) {
				const lines = s.jsonl.trim().split('\n').map((l) => JSON.parse(l));
				expect(lines[0]).toMatchObject({ event: 'header', hold_at_end: true, timestamp: CTX.compiledAt });
				expect(lines.at(-1)).toMatchObject({ event: 'footer', frames: s.frameCount });
				expect(lines.length).toBe(s.frameCount + 2);
				expect(lines[1].goal).toEqual(s.startPose);
				expect(lines.at(-2).goal).toEqual(s.endPose);
				expect(s).toMatchObject({ arrivalTolerance: 150, hasFires: false });
			}
		});

		it("recording names are 'sp-<hash8>-<stepId>': stable across compile times, changed by the content", () => {
			const a = plays(flat(compile().tracks.arm));
			const b = plays(flat(compile({}, {}, { ...CTX, compiledAt: '2027-01-01T00:00:00.000Z', compiledBy: 'other', name: 'Other' }).tracks.arm));
			const c = plays(flat(compile({ cart: { ...inputs().cart, z: 86.4 } }).tracks.arm));
			expect(a[0].recording).toMatch(/^sp-[0-9a-f]{8}-arm\.start\.grab$/);
			const hash = a[0].recording.slice(3, 11);
			for (const s of a) expect(s.recording).toBe(`sp-${hash}-${s.id}`);
			expect(b.map((s) => s.recording)).toEqual(a.map((s) => s.recording));
			expect(c[0].recording).not.toBe(a[0].recording);
			expect(JSON.stringify(compile())).toBe(JSON.stringify(compile()));
		});

		it('no fail animation: refused, like the protocol mode (§14.7)', () => {
			expect(() => compile({ arm: { ...FAKE_ARM, fail: null } })).toThrow('Fail Animation Required');
		});

		it('each animation plays at its own rate; a chained withdraw + grab at the default (§14.13)', () => {
			const slow = { ...FAKE_ARM, grab: { ...FAKE_ARM.grab, rateHz: 10 }, withdraw: { ...FAKE_ARM.withdraw, rateHz: 20 }, fail: { ...FAKE_ARM.fail, rateHz: 15 } };
			const p = compile({ arm: { ...slow, rateHz: 25 } });
			const byId = (id: string) => plays(flat(p.tracks.arm)).find((s) => s.id === id)!;
			const frames = (s: PlayArmStep) => s.frameCount;
			const base = compile({ arm: { ...FAKE_ARM } });
			const baseById = (id: string) => plays(flat(base.tracks.arm)).find((s) => s.id === id)!;
			// same keyframes, a lower rate: fewer frames, the same duration
			expect(frames(byId('arm.start.grab'))).toBeLessThan(frames(baseById('arm.start.grab')));
			expect(byId('arm.start.grab').durationS).toBeCloseTo(baseById('arm.start.grab').durationS, 6);
			expect(frames(byId('arm.c3.fill.withdraw'))).toBeLessThan(frames(baseById('arm.c3.fill.withdraw')));
			expect(frames(byId('arm.c3.fill.withdraw'))).toBeGreaterThan(frames(byId('arm.start.grab')));
			expect(frames(byId('arm.c1.skip.fail'))).toBeLessThan(frames(baseById('arm.c1.skip.fail')));
			expect(frames(byId('arm.c1.fill.withdraw-grab'))).toBe(frames(baseById('arm.c1.fill.withdraw-grab')));
			// no own rate: arm.rateHz
			const fallback = compile({ arm: { ...FAKE_ARM, rateHz: 10 } });
			expect(plays(fallback.tracks.arm)[0].frameCount).toBe(frames(byId('arm.start.grab')));
		});
	});

	it('zones contain every point the program moves to, with liftedZ above them all and inside the bounds', () => {
		const p = compile();
		const box = (n: string) => p.zones.find((z) => z.name === n)!;
		const inBox = (pt: { x: number; y: number; z: number }, b: { min: any; max: any }) =>
			pt.x >= b.min.x && pt.x <= b.max.x && pt.y >= b.min.y && pt.y <= b.max.y && pt.z >= b.min.z && pt.z <= b.max.z;
		for (const s of flat(p.tracks.ot2)) {
			if (s.type !== 'move') continue;
			const adj = 10;
			for (const dx of s.applyAdjust ? [-adj, adj] : [0]) for (const dy of s.applyAdjust ? [-adj, adj] : [0]) expect(inBox({ x: s.to.x + dx, y: s.to.y + dy, z: s.to.z }, box(s.zone)), s.id).toBe(true);
		}
		const cal = { x: 59, y: 204, z: 26 };
		for (const pt of [{ x: cal.x - 0.6 - 5, y: cal.y - 6.5, z: cal.z }, { x: cal.x + 8.829, y: cal.y - 7.5 - 5, z: cal.z }, { x: cal.x + 2, y: cal.y + 1, z: cal.z + 60 }]) expect(inBox(pt, box('calibrator'))).toBe(true);
		expect(p.liftedZ).toBe(LIFTED_Z_MM);
		for (const n of ['stage', 'calibrator']) expect(box(n).max.z).toBeLessThan(p.liftedZ);
		for (const z of p.zones) {
			expect(z.min.x).toBeGreaterThanOrEqual(p.bounds.min.x);
			expect(z.max.x).toBeLessThanOrEqual(p.bounds.max.x);
			expect(z.max.y).toBeLessThanOrEqual(p.bounds.max.y);
		}
		expect(p.runner).toEqual({ lookahead: 1, armPiUrl: 'http://169.254.42.1:8000', armLinkLostMs: 3000 });
	});

	it('refuses what the .py refuses: untaught cart or scan, carts out of range', () => {
		expect(() => compile({ cart: { ...inputs().cart, x: 0 } })).toThrow(/Cart Location Not Taught/);
		expect(() => compile({ scan: { x: 220, y: 248, z: 0 } })).toThrow(/Scan Position Not Taught/);
		expect(() => compile({}, { carts: 0 })).toThrow(/Carts Must Be 1 To 24/);
		expect(() => compile({}, { carts: 25 })).toThrow(/Carts Must Be 1 To 24/);
	});

	it("refuses values outside the .py's run-time parameter ranges (the robot would refuse the run)", () => {
		expect(() => compile({ dispenseDepth: 3 })).toThrow(/Dispense Depth Must Be -2 To 2.5/);
		expect(() => compile({ dispenseDepth: -2.5 })).toThrow(/Dispense Depth/);
		expect(() => compile({ gateVolumes: { g1: 1.6, g2: NaN, g3: 1.6, g4: 1.6 } })).toThrow(/Gate 2 Volume/);
		expect(() => compile({ gateVolumes: { g1: 0, g2: 1.6, g3: 1.6, g4: 1.6 } })).toThrow(/Gate 1 Volume Must Be 0.1 To 20/);
		expect(() => compile({ aspirateRemainder: -1 })).toThrow(/Aspirate Remainder/);
		expect(() => compile({ cart: { ...inputs().cart, holeOffsets: [{ dx: 0, dy: 6, dz: 0 }] } })).toThrow(/Hole 1 dy/);
		expect(() => compile({ tuberack: { ...inputs().tuberack, offset: { x: 0, y: 0, z: 12 } } })).toThrow(/Tube Rack Offset Z/);
		expect(() => compile({ calibrator: { ...inputs().calibrator, maxTipAdjust: 20 } })).toThrow(/Max Tip Adjust/);
		expect(() => compile({ tip: { firstTipIndex: 96, exact: true, refilled: false } })).toThrow(/Tip Rack Empty/);
		expect(compile({ tip: { firstTipIndex: 96, exact: false, refilled: true } }).setup.tiprackRefilled).toBe(true);
	});

	it('tip calibration off: the probe step stays, disabled (adjust 0, 0 at run time)', () => {
		expect(compile({ useTipCalibration: false }).tracks.ot2.find((s) => s.type === 'probeTip')).toMatchObject({ enabled: false });
	});
});
