import { describe, expect, it } from 'vitest';
import { planReagentDryFill, reagentAspirateBelowRim, reagentLiquidHeight, reagentTrips } from './reagent-dry-fill-plan';
import { REAGENT_WELL_NAMES } from './stage-geometry';

describe('reagent Dry Fill plan', () => {
	it('uses the typical procedure numbers', () => {
		expect(reagentTrips(3, 19)).toEqual([3]);
		expect(reagentTrips(12, 19)).toEqual([10, 2]);
		expect(reagentLiquidHeight(40)).toBe(0.01);
		expect(reagentLiquidHeight(250)).toBeCloseTo(1.84, 2);
		// One cart, 3 wells: 107 µL in the tube, 68.979 aspirated → floor clamp (48.2 + 1.5).
		expect(reagentAspirateBelowRim(107, 68.979, 1.5)).toBeCloseTo(89 - 49.7, 3);
	});

	it('fills each reagent column from its tube, in the typical order', () => {
		const plan = planReagentDryFill({ wells: REAGENT_WELL_NAMES, wellVolume: 19, minTipClearanceMm: 1.5, tubeDepthMm: 40.8 });
		expect(plan.kind).toBe('reagent');
		expect(plan.batches.map((b) => b.holes.map((h) => h.name))).toEqual([
			['X7', 'W7', 'V7'],
			['X5', 'W5', 'V5'],
			['X3', 'W3', 'V3'],
			['X1', 'W1', 'V1']
		]);
		expect(plan.batches[0].aspirateVolume).toBeCloseTo(68.979, 3);
		expect(plan.cartVolume).toBe(228);
		const tubes = plan.steps.filter((s) => s.op === 'tube').map((s) => (s as { well?: string }).well);
		expect([...new Set(tubes)]).toEqual(['D3', 'D4', 'D5', 'D6']);
		// One trip per reagent → blow out twice, 2.4 mm off the bottom.
		expect(plan.steps.filter((s) => s.op === 'blowOut')).toHaveLength(8);
		expect(plan.steps.some((s) => s.op === 'tube' && s.belowRimMm === 38.4)).toBe(true);
		expect(plan.steps[plan.steps.length - 1]).toEqual({ op: 'lift' });
	});

	it('fills only the rows and reagents given', () => {
		const plan = planReagentDryFill({ wells: ['V1', 'V3', 'V5', 'V7'], reagents: ['well_5'], wellVolume: 19, minTipClearanceMm: 1.5, tubeDepthMm: 40.8 });
		expect(plan.batches.map((b) => b.holes.map((h) => h.name))).toEqual([['V1']]);
	});
});
