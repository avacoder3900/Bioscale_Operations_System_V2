/**
 * compileArmReagentLine: protocols/Reagent_Filling_GEN7_ArmStage.py as a Step
 * Program (STEP-PROGRAM-1 §14.24). Numbers worked from the .py's constants.
 */
import { describe, expect, it } from 'vitest';
import { compileArmReagentLine } from '.';
import {
	P300_FLOW_UL_S,
	REAGENT_DISPENSE_FLOW_UL_S,
	REAGENT_LIFT_MODE_REFUSAL,
	reagentAspirateVolume,
	reagentTrips,
	resolveReagentDelays
} from './arm-reagent-line';
import { buildReagentVectorProgram, reagentVectorInputs, reagentVectorOptions, type ReagentVectorOptions } from '../__vectors__/build';
import { checkProgram } from '../check';
import { nominalScenario, simulate } from '../simulate';
import type { Step, StepProgram } from '../types';

const BASE: ReagentVectorOptions = { name: 'Reagent', carts: 2, chainGrab: true, finalHome: false, scanSource: 'ot2-scanner' };
const CTX = { compiledAt: '2026-12-10T00:00:00.000Z', compiledBy: 'test', name: 'Reagent' };

function flat(steps: Step[]): Step[] {
	return steps.flatMap((s) => (s.type === 'ifDecision' ? [s, ...flat(s.fill), ...flat(s.skip)] : [s]));
}
const all = (p: StepProgram) => flat(p.tracks.ot2);

describe('the .py planning', () => {
	it('plan_trips: floor((200 - 1.979) / 19) = 10 wells a trip', () => {
		expect(reagentTrips(3, 19)).toEqual([3]);
		expect(reagentTrips(23, 19)).toEqual([10, 10, 3]);
		expect(() => reagentTrips(1, 250)).toThrow(/Does Not Fit/);
	});
	it('aspirate = n × 19 + 10 + 1.979, in the .py order', () => {
		expect(reagentAspirateVolume(3, 19)).toBe(3 * 19 + 10 + 1.979);
	});
	it('flow rates: the p300 default at API 2.19 and the dispense rate 0.325 of it', () => {
		expect(P300_FLOW_UL_S).toBe(92.86);
		expect(REAGENT_DISPENSE_FLOW_UL_S).toBe(92.86 * 0.325);
	});
	it('delays: wax-only keys are accepted and unused; an unknown key is refused', () => {
		expect(resolveReagentDelays({ settle: 9, afterWell: 0.5 })).toEqual({ arriveSettle: 0.3, afterWell: 0.5 });
		expect(() => resolveReagentDelays({ nap: 1 })).toThrow('Unknown Delay nap');
	});
});

describe('compileArmReagentLine', () => {
	const p = buildReagentVectorProgram(BASE);

	it('setup: the p300 on the left, the racks, a clamped model and a source per tube, the reagent tracker', () => {
		expect(p.meta).toMatchObject({ kind: 'arm-reagent-line', fluid: 'reagent', carts: 2 });
		expect(p.setup.pipette).toEqual({ name: 'p300_single_gen2', mount: 'left' });
		expect(p.setup.labware.map((l) => [l.role, l.slot, l.loadName])).toEqual([
			['tiprack', '11', 'cosmas_and_damian_biotix_96_200ul_tiprack'],
			['tuberack', '10', 'custom_2ml_24_tube_rack']
		]);
		expect(p.setup.tubeModels?.map((m) => m.well)).toEqual(['D3', 'D4', 'D5', 'D6']);
		expect(p.setup.tubeModels?.every((m) => m.lookup === 'clamped' && m.rimZ === 89 && m.bottomZ === 48.2)).toBe(true);
		// source_volumes: 50 + carts × 19 × 3 wells (one per row)
		expect(p.setup.sourceVolumes).toEqual({ D3: 164, D4: 164, D5: 164, D6: 164 });
		expect(p.setup.sourceVolume).toBe(656);
		expect(p.setup.tipTracker).toBe('reagent');
		expect([p.setup.maxPerAspiration, p.setup.tipCapacity]).toEqual([200, 210]);
	});

	it('Lift Mode Home only: every lift is the full Z home', () => {
		expect(all(p).filter((s) => s.type === 'lift').every((s) => s.type === 'lift' && s.toZ === undefined)).toBe(true);
		const inputs = reagentVectorInputs(BASE);
		expect(() => compileArmReagentLine(inputs, { ...reagentVectorOptions(BASE), liftMode: 'safeHeight', safeTravelZ: 140 }, CTX)).toThrow(REAGENT_LIFT_MODE_REFUSAL);
	});

	it('four probed tips a cart, the p300 probe geometry, filled after the last stage lift', () => {
		const c1 = all(p).filter((s) => s.id.startsWith('ot2.c1.fill'));
		expect(c1.filter((s) => s.type === 'pickUpTip')).toHaveLength(3 + 1); // reagents 2-4, then cart 2's first tip
		expect(c1.filter((s) => s.type === 'dropTip')).toHaveLength(4);
		const probe = all(p).find((s) => s.type === 'probeTip');
		expect(probe?.type === 'probeTip' && probe.geometry).toEqual({ xStart: { dx: -1.4, dy: -7 }, yStart: { dx: 8.829, dy: -7.5 }, exit: { dx: 2, dy: 1 } });
		const ids = c1.map((s) => s.id);
		const filled = ids.indexOf('ot2.c1.fill.filled');
		expect(ids[filled - 1]).toBe('ot2.c1.fill.d6.t1.leave');
		expect(ids[filled + 1]).toBe('ot2.c1.fill.d6.t1.blowout');
	});

	it('one trip a reagent: lift, aspirate, touch tip, drip, three wells, leave, one blow-out at the bottom + 2.4', () => {
		const t = all(p).filter((s) => s.id.startsWith('ot2.c1.fill.d3.t1.') && s.type !== 'delay');
		expect(t.map((s) => s.type)).toEqual([
			'lift', 'aspirate', 'touchTip', 'dispenseToWell',
			...Array(3).fill(['lift', 'move', 'move', 'dispense', 'move']).flat(),
			'lift', 'blowOut'
		]);
		const asp = t[1];
		expect(asp).toMatchObject({ type: 'aspirate', well: 'D3', volume: 3 * 19 + 10 + 1.979, flowRate: 92.86, depth: 'tubeModel' });
		expect(t[2]).toMatchObject({ type: 'touchTip', well: 'D3', vOffset: -1, radius: 1, speed: 60 });
		expect(t[3]).toMatchObject({ type: 'dispenseToWell', volume: 0.25, flowRate: 92.86 * 0.325, well: 'D3', origin: 'top' });
		expect(t.filter((s) => s.type === 'dispense').map((s) => s.type === 'dispense' && [s.hole, s.source, s.volume])).toEqual([
			['X7', 'D3', 19],
			['W7', 'D3', 19],
			['V7', 'D3', 19]
		]);
		expect(t.at(-1)).toMatchObject({ type: 'blowOut', well: 'D3', origin: 'bottom', offset: { x: 0, y: 0, z: 2.4 }, flowRate: 92.86 });
	});

	it('the Safe Stop blows back into the held tube, then drops the tip', () => {
		expect(p.safeStop.map((s) => [s.type, 'well' in s ? s.well : null])).toEqual([
			['lift', null],
			['moveToWell', 'held'],
			['blowOut', 'held'],
			['lift', null],
			['dropTip', null],
			['home', null]
		]);
	});

	it('passes the check and simulates cleanly, with the same arm track as wax', () => {
		const r = checkProgram(p, { checkedAt: CTX.compiledAt });
		expect(r.errors).toEqual([]);
		const sim = simulate(p, nominalScenario(p));
		expect(sim.error).toBeNull();
		expect(flat(p.tracks.arm).map((s) => s.id)).toContain('arm.c1.fill.withdraw-grab');
	});

	it('a skipped last cart keeps its parked tip until the Wind-Down drop; the check gives no warnings', () => {
		const r = checkProgram(p, { checkedAt: CTX.compiledAt });
		expect(r.warnings).toEqual([]);
		const sim = simulate(p, { ...nominalScenario(p), decisions: { 1: 'fill', 2: 'skip' } });
		expect(sim.error).toBeNull();
		const tail = sim.ot2.slice(-3).map((c) => [c.stepId, c.commandType]);
		expect(tail).toEqual([
			['ot2.end.lift-drop', 'home'],
			['ot2.end.drop', 'moveToAddressableAreaForDropTip'],
			['ot2.end.drop', 'dropTipInPlace']
		]);
		// Fill, skip, fill: the skipped cart's parked tip fills cart 3's first reagent.
		const q = buildReagentVectorProgram({ ...BASE, carts: 3 });
		const s3 = simulate(q, { ...nominalScenario(q), decisions: { 1: 'fill', 2: 'skip', 3: 'fill' } });
		expect(s3.error).toBeNull();
		expect(s3.ot2.filter((c) => c.commandType === 'pickUpTip')).toHaveLength(1 + 4 + 3);
	});

	it('refuses an untaught reagent cart, the dispense depth past the .py range, a wax fluid', () => {
		const inputs = reagentVectorInputs(BASE);
		const opts = reagentVectorOptions(BASE);
		expect(() => compileArmReagentLine({ ...inputs, cart: { ...inputs.cart, x: 0 } }, opts, CTX)).toThrow('Reagent Cart Location Not Taught');
		expect(() => compileArmReagentLine({ ...inputs, dispenseDepth: 3.5 }, opts, CTX)).toThrow('Dispense Depth Must Be -5 To 3');
		expect(() => compileArmReagentLine(inputs, { ...opts, fluid: 'wax' }, CTX)).toThrow('Fluid Must Be Reagent');
	});

	it('Channels To Fill picks the rows, as for wax: channel C alone fills row X only, the tubes hold one well a cart', () => {
		const inputs = reagentVectorInputs(BASE);
		const holes = (channels: { c: boolean; b: boolean; a: boolean }) => {
			const p = compileArmReagentLine({ ...inputs, channels }, reagentVectorOptions(BASE), CTX);
			const d = all(p).filter((s) => s.type === 'dispense') as { hole?: string; cart?: number }[];
			return { p, rows: [...new Set(d.map((s) => s.hole!.replace(/\d+$/, '')))].sort(), perCart: d.filter((s) => s.cart === 1).length };
		};
		const c = holes({ c: true, b: false, a: false });
		expect(c.rows).toEqual(['X']);
		expect(c.perCart).toBe(4);
		expect(c.p.setup.sourceVolumes).toEqual({ D3: 50 + 2 * 19, D4: 50 + 2 * 19, D5: 50 + 2 * 19, D6: 50 + 2 * 19 });
		expect(holes({ c: false, b: true, a: true }).rows).toEqual(['V', 'W']);
		// Every box off means all three, as the .py's channel_rows.
		expect(holes({ c: false, b: false, a: false }).perCart).toBe(12);
	});
});
