import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileArmWaxLine } from '$lib/step-program/compile/index';
import { inputsFromFixture, type GoldenFixture } from '$lib/step-program/compile/test-support/golden';
import { CART_DISPENSE_FLOW_UL_S, DELAY_DEFAULTS, PREJUMP_MM } from '$lib/step-program/compile/constants';
import type { Step } from '$lib/step-program/types';
import { reagentFillMotion, waxFillMotion, type FillOp } from './fill-motion';
import { STAGE_PREJUMP_MM, stageTargets, type HoleOffsets } from './stage-geometry';

const here = dirname(fileURLToPath(import.meta.url));
// 2ed9b6e5: one cart, all three channels (three trips, row changes).
const fixture = JSON.parse(
	readFileSync(resolve(here, '../step-program/__fixtures__/golden-2ed9b6e5-7500-4656-9559-baddd8f42c6a.json'), 'utf8')
) as GoldenFixture;

function flat(steps: Step[]): Step[] {
	return steps.flatMap((s) => (s.type === 'ifDecision' ? [s, ...flat(s.fill), ...flat(s.skip)] : [s]));
}

type Motion = { kind: 'lift' } | { kind: 'move'; to: { x: number; y: number; z: number }; direct: boolean } | { kind: 'wait'; ms: number };

describe('waxFillMotion', () => {
	const { inputs, options } = inputsFromFixture(fixture);
	const program = compileArmWaxLine(inputs, { ...options, carts: 1 }, { compiledAt: '2026-12-10T00:00:00.000Z', compiledBy: 't', name: 't' });
	const offsets: HoleOffsets = {};
	const names = stageTargets(0, 0, 0).map((h) => h.name);
	names.forEach((n, i) => {
		const o = inputs.cart.holeOffsets?.[i];
		if (o) offsets[n] = { dx: o.dx, dy: o.dy, dz: o.dz };
	});
	const all = stageTargets(inputs.cart.x, inputs.cart.y, inputs.cart.z, inputs.cart.rotationDeg, offsets);

	it('plays each trip exactly as the compiled run moves into its holes', () => {
		const steps = flat(program.tracks.ot2);
		for (const [bi, batch] of (program.meta.inputs.batches as { holes: string[] }[]).entries()) {
			const prefix = `ot2.c1.fill.b${bi + 1}.h`;
			// The run's moves into the trip's holes, up to each dispense (the dispense is the page's wait).
			const run: Motion[] = [];
			for (const s of steps) {
				if (!s.id.startsWith(prefix)) continue;
				if (s.type === 'lift') run.push({ kind: 'lift' });
				else if (s.type === 'move') run.push({ kind: 'move', to: s.to, direct: s.direct });
				else if (s.type === 'delay') run.push({ kind: 'wait', ms: Math.round(s.seconds * 1000) });
				else if (s.type === 'dispense') run.push({ kind: 'wait', ms: Math.round((s.volume / s.flowRate) * 1000) });
			}
			run.push({ kind: 'lift' }); // leave()
			const holes = batch.holes.map((n) => all.find((h) => h.name === n)!);
			const page = waxFillMotion(holes, inputs.dispenseDepth, inputs.gateVolumes).filter(
				(o): o is Extract<FillOp, Motion> => o.kind === 'lift' || o.kind === 'move' || o.kind === 'wait'
			);
			expect(page).toEqual(run);
		}
	});

	it('never travels across holes below the pre-jump height', () => {
		const holes = all.slice(0, 8);
		const ops = waxFillMotion(holes, 1, { g1: 1.8, g2: 2.2, g3: 2.2, g4: 2.2 });
		const moves = ops.filter((o) => o.kind === 'move') as Extract<FillOp, { kind: 'move' }>[];
		for (const m of moves) {
			const h = holes.find((w) => Math.abs(w.x - m.to.x) < 1e-9 && Math.abs(w.y - m.to.y) < 1e-9)!;
			// Every move ends over a hole: at rim + pre-jump, or straight down at the dispense height.
			expect([h.z + PREJUMP_MM, h.z - 1].some((z) => Math.abs(z - m.to.z) < 1e-9) || m.to.z >= h.z + PREJUMP_MM).toBe(true);
		}
		// A row change (X → W) lifts and arrives anew.
		const w2 = ops.findIndex((o) => o.kind === 'hole' && o.hole === 'W2');
		expect(ops[w2 + 1]).toEqual({ kind: 'lift' });
		expect(ops[w2 + 2]).toMatchObject({ kind: 'move', direct: false });
		expect(ops[w2 + 3]).toEqual({ kind: 'wait', ms: DELAY_DEFAULTS.arriveSettle * 1000 });
	});

	it('holds each hole for its gate dispense time and sends no speed', () => {
		const ops = waxFillMotion(all.slice(0, 1), 0, { g1: 1, g2: 1, g3: 1, g4: 2.457 });
		expect(ops.at(-2)).toEqual({ kind: 'wait', ms: Math.round((2.457 / CART_DISPENSE_FLOW_UL_S) * 1000) });
		expect(ops.some((o) => o.kind === 'move' && o.speed !== undefined)).toBe(false);
	});
});

describe('reagentFillMotion', () => {
	it('keeps the page approach: up, pre-jump, depth, dwell, pre-jump, up', () => {
		const [h] = stageTargets(100, 100, 50);
		expect(reagentFillMotion([h], 2, { dwellMs: 1000, speed: 20 })).toEqual([
			{ kind: 'hole', hole: h.name, n: 1, of: 1 },
			{ kind: 'lift' },
			{ kind: 'move', to: { x: h.x, y: h.y, z: 50 + STAGE_PREJUMP_MM }, direct: false, speed: 20 },
			{ kind: 'move', to: { x: h.x, y: h.y, z: 48 }, direct: true, speed: 20 },
			{ kind: 'atDepth' },
			{ kind: 'wait', ms: 1000 },
			{ kind: 'move', to: { x: h.x, y: h.y, z: 50 + STAGE_PREJUMP_MM }, direct: true, speed: 20 },
			{ kind: 'lift' }
		]);
	});
});
