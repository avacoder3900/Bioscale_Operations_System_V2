/**
 * Numbers worked by hand from protocols/Wax_Filling_GEN7_ArmStage.py
 * (source_height, tube_depth_for, park) on the live tube rack: A3 rim at
 * 68.75 + 38.6 = 107.35 mm, bottom 68.75 mm, min_tip_clearance 1.5 mm.
 */
import { describe, expect, it } from 'vitest';
import {
	aspirateBelowRim,
	bisectLeft,
	clampedDepth,
	clampedLiquidHeight,
	floorBelowRim,
	ledgerAfter,
	liquidHeight,
	parkBelowRim,
	sourceHeight,
	startLedger,
	tubeDepthFor,
	tubeModelFor,
	TubeModelError
} from './tube-model';
import type { Step, TubeModel } from './types';

const TABLE: [number, number][] = [
	[50, 3.8], [100, 4.15], [150, 5.65], [200, 6.57], [300, 7.71], [400, 9.9],
	[500, 11.1], [750, 15.01], [1000, 19.12], [1500, 26.33], [2000, 33.6], [2250, 37.06]
];
const model: TubeModel = {
	well: 'A3',
	rimZ: 107.35,
	bottomZ: 68.75,
	table: TABLE,
	coverMm: 2,
	maxDepthBelowRim: 50.25,
	minTipClearance: 1.5,
	deadVolume: 50
};

describe('bisectLeft (Python bisect.bisect_left)', () => {
	const keys = TABLE.map((r) => r[0]);
	it('returns the first index whose key is >= v', () => {
		expect(bisectLeft(keys, 10)).toBe(0);
		expect(bisectLeft(keys, 50)).toBe(0);
		expect(bisectLeft(keys, 50.0001)).toBe(1);
		expect(bisectLeft(keys, 120)).toBe(2);
		expect(bisectLeft(keys, 2000)).toBe(10);
		expect(bisectLeft(keys, 2001)).toBe(11);
		expect(bisectLeft(keys, 9999)).toBe(12);
	});
});

describe('liquidHeight / sourceHeight (the .py lookup, quirks kept)', () => {
	it('a table key reads its own height', () => {
		expect(liquidHeight(TABLE, 500)).toBe(11.1);
		expect(liquidHeight(TABLE, 2000)).toBe(33.6);
		expect(sourceHeight(model, 500)).toBeCloseTo(68.75 + 11.1, 12);
	});
	it('between keys it uses the UPPER segment, extended backwards (bisect_left)', () => {
		// 120 µL: c = 2 (150), ratio (120-150)/(200-150) = -0.6, 5.65 + 0.92 × -0.6 = 5.098
		expect(liquidHeight(TABLE, 120)).toBeCloseTo(5.098, 12);
		// not the textbook 4.15 + (5.65-4.15)×0.4 = 4.75
		expect(liquidHeight(TABLE, 120)).not.toBeCloseTo(4.75, 3);
		// 38.5 µL (below the first key): c = 0, ratio -0.23, 3.8 + 0.35 × -0.23 = 3.7195
		expect(liquidHeight(TABLE, 38.5)).toBeCloseTo(3.7195, 12);
		// 51.3 µL: c = 1 (100), ratio -0.974, 4.15 + 1.5 × -0.974 = 2.689
		expect(liquidHeight(TABLE, 51.3)).toBeCloseTo(2.689, 12);
	});
	it('past 2000 µL the .py raises IndexError; so does the port', () => {
		expect(() => liquidHeight(TABLE, 2000.5)).toThrow(TubeModelError);
		expect(() => liquidHeight(TABLE, 3000)).toThrow(TubeModelError);
		expect(() => liquidHeight(TABLE, NaN)).toThrow(TubeModelError);
	});
});

describe('tubeDepthFor (tube_depth_for)', () => {
	it('one cart, channel A: 56.4 µL in the tube, aspirate 6.4 + 11.5 = 17.9 µL', () => {
		// source_height(38.5) = 68.75 + 3.7195 = 72.4695; end = 107.35 - 72.4695 = 34.8805; + 2 = 36.8805
		// tip z = 107.35 - 36.8805 = 70.4695 >= floor 70.25, so no clamp
		expect(tubeDepthFor(model, 56.4, 17.9)).toBeCloseTo(36.8805, 10);
	});
	it('clamps to the floor + min_tip_clearance', () => {
		// 3 carts: 69.2 - 17.9 = 51.3 µL → 2.689 mm; end 35.911 + 2 = 37.911 → tip z 69.439 < 70.25
		// → 107.35 - 70.25 = 37.1
		expect(tubeDepthFor(model, 69.2, 17.9)).toBeCloseTo(37.1, 10);
		expect(floorBelowRim(model)).toBeCloseTo(37.1, 10);
	});
	it('a fuller tube sits higher', () => {
		// 500 + 17.9 → source_height(500) = 79.85; end 27.5; + 2 = 29.5
		expect(tubeDepthFor(model, 517.9, 17.9)).toBeCloseTo(29.5, 10);
	});
	it('None (null) past the max depth', () => {
		const deep: TubeModel = { ...model, rimZ: 128.75 }; // 60 mm deep tube
		// 50 µL left → 3.8 mm; end = 60 - 3.8 = 56.2; + 2 = 58.2 > 50.25
		expect(tubeDepthFor(deep, 67.9, 17.9)).toBeNull();
	});
});

describe('parkBelowRim (park)', () => {
	it('parks at the aspirate height for max(holding, remainder)', () => {
		expect(parkBelowRim(model, 56.4, 17.9, 11.5)).toEqual({ belowRim: tubeDepthFor(model, 56.4, 17.9), fallback: false });
		// holding 0 → the remainder: 56.4 - 11.5 = 44.9 → c=0, ratio -0.102, 3.8 - 0.0357 = 3.7643
		// end 38.6 - 3.7643 = 34.8357; + 2 = 36.8357
		expect(parkBelowRim(model, 56.4, 0, 11.5).belowRim).toBeCloseTo(36.8357, 10);
	});
	it('falls back to the floor + min_tip_clearance when the model says too deep', () => {
		const deep: TubeModel = { ...model, rimZ: 128.75 };
		expect(parkBelowRim(deep, 67.9, 17.9, 11.5)).toEqual({ belowRim: 128.75 - (68.75 + 1.5), fallback: true });
	});
});

describe('the ledger (the .py bookkeeping every depth uses)', () => {
	const asp: Step = { id: 'a', label: 'Aspirate', type: 'aspirate', volume: 17.9, flowRate: 7.56, well: 'A3', depth: 'tubeModel', draw: true };
	const disp: Step = { id: 'd', label: 'Dispense', type: 'dispense', volume: 1.6, flowRate: 2.457, draw: true };
	it('aspirate sets holding; dispense lowers the source; drip-back changes nothing', () => {
		let l = startLedger({ sourceVolume: 69.2, tubeModel: model });
		l = ledgerAfter(asp, l, 'A3');
		expect(l).toEqual({ sources: { A3: 69.2 }, holding: 17.9 });
		l = ledgerAfter({ id: 'k', label: 'Drip', type: 'dispenseToWell', volume: 0.25, flowRate: 3.78, labware: 'tuberack', well: 'A3', origin: 'top', offset: { x: 0, y: 0, z: 0 }, draw: true }, l, 'A3');
		expect(l).toEqual({ sources: { A3: 69.2 }, holding: 17.9 });
		for (let i = 0; i < 4; i++) l = ledgerAfter(disp, l, 'A3');
		expect(l.sources.A3).toBeCloseTo(62.8, 10);
		expect(l.holding).toBe(17.9);
	});
	it('cartOutcome filled resets holding (park_for(cart, source, 0)); skipped keeps it', () => {
		const l = { sources: { A3: 62.8 }, holding: 17.9 };
		expect(ledgerAfter({ id: 'o', label: 'Skipped', type: 'cartOutcome', cart: 1, outcome: 'skipped' }, l, 'A3')).toEqual(l);
		expect(ledgerAfter({ id: 'o', label: 'Filled', type: 'cartOutcome', cart: 1, outcome: 'filled' }, l, 'A3')).toEqual({ sources: { A3: 62.8 }, holding: 0 });
		expect(ledgerAfter({ id: 'b', label: 'Blow Out', type: 'blowOut', labware: 'tuberack', well: 'A3', flowRate: 7.56, draw: true }, l, 'A3').holding).toBe(0);
		expect(ledgerAfter({ id: 't', label: 'Drop', type: 'dropTip' }, l, 'A3').holding).toBe(0);
	});
	it('aspirateBelowRim uses the ledger source, or a fixed depth', () => {
		expect(aspirateBelowRim(model, { sources: { A3: 56.4 }, holding: 0 }, 'tubeModel', 17.9)).toBeCloseTo(36.8805, 10);
		expect(aspirateBelowRim(model, { sources: { A3: 56.4 }, holding: 0 }, { belowTop: 12 }, 17.9)).toBe(12);
	});
});

/**
 * The reagent .py (Reagent_Filling_GEN7_ArmStage.py liquid_height +
 * aspirate_depth_below_rim): rim 89.0, bottom 48.2, cover 2, clamped table.
 * Values worked by hand from its table.
 */
describe('the reagent tubes (clamped lookup, a ledger per tube)', () => {
	const RT: [number, number][] = [
		[50, 0.01], [100, 0.02], [150, 0.03], [200, 1.27], [300, 2.41], [400, 4.6],
		[500, 5.8], [750, 9.71], [1000, 13.82], [1500, 22.03], [2000, 28.3], [2250, 31.76]
	];
	const tube = (well: string): TubeModel => ({ well, rimZ: 89, bottomZ: 48.2, table: RT, coverMm: 2, maxDepthBelowRim: 40.8, minTipClearance: 1.5, deadVolume: 50, lookup: 'clamped' });
	const setup = { sourceVolume: 2 * 278, tubeModel: tube('D3'), tubeModels: [tube('D3'), tube('D4')], sourceVolumes: { D3: 278, D4: 278 } };
	it('interpolates and clamps to the table ends', () => {
		expect(clampedLiquidHeight(RT, 10)).toBe(0.01);
		expect(clampedLiquidHeight(RT, 9000)).toBe(31.76);
		expect(clampedLiquidHeight(RT, 250)).toBeCloseTo(1.84, 12);
	});
	it('the depth is cover under the liquid left, floored at bottom + clearance, never refused', () => {
		// 278 µL, 68.979 µL drawn: 209.021 µL left -> h 1.3728…, target 47.5728… < the floor 49.7
		expect(clampedDepth(tube('D3'), 278, 68.979)).toBeCloseTo(89 - 49.7, 12);
		// 2000 µL, nothing drawn: target 48.2 + 28.3 - 2 = 74.5 -> 14.5 below the rim
		expect(clampedDepth(tube('D3'), 2000, 0)).toBeCloseTo(14.5, 12);
		expect(tubeDepthFor(tube('D3'), 50, 200)).toBeCloseTo(89 - 49.7, 12);
	});
	it('each tube keeps its own source; a dispense drops its source tube', () => {
		let l = startLedger(setup);
		expect(l).toEqual({ sources: { D3: 278, D4: 278 }, holding: 0 });
		l = ledgerAfter({ id: 'a', label: 'Aspirate', type: 'aspirate', volume: 68.979, flowRate: 92.86, well: 'D4', depth: 'tubeModel', draw: true }, l, 'D3');
		l = ledgerAfter({ id: 'd', label: 'Dispense', type: 'dispense', volume: 19, flowRate: 30.1795, draw: true, source: 'D4' }, l, 'D3');
		expect(l.sources).toEqual({ D3: 278, D4: 259 });
		expect(aspirateBelowRim(tube('D4'), { sources: { D3: 2000, D4: 2000 }, holding: 0 }, 'tubeModel', 0)).toBeCloseTo(14.5, 12);
		expect(tubeModelFor(setup, 'D4')?.well).toBe('D4');
		expect(tubeModelFor(setup, 'A3')).toBeNull();
	});
});
