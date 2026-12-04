/**
 * The golden comparison (STEP-PROGRAM-1 §6.7): compile a program from the
 * inputs a real recorded loop ran with, expand its OT-2 track, and require
 * every motion, liquid and tip command to match what the robot recorded.
 *
 * Fixtures (scripts/step-program/export-golden.ts, read-only export):
 *   63dfe4fd  B07 2026-11-09  2 carts: fill + SKIP, channel C, tip rack refilled (the spec's pick)
 *   435a399e  B07 2026-11-06  2 carts: fill + fill, channel A, V2 hole correction
 *   2ed9b6e5  B07 2026-11-19  1 cart, all three channels (3 batches), CALIB-5 rack offsets, BIMS exact tip
 *
 * The expansion is this builder's own OT-2-only helper (test-support/golden.ts);
 * at integration the orchestrator switches it to simulate() (builder A).
 *
 * ALLOWED DIFFERENCES (spec §6.7), each with its reason:
 *   - comment / waitForResume: the protocol mode's BIMS handshake; a Step Program has none.
 *   - loadLabware / loadPipette / reloadLabware: run setup; the runner loads with its own ids.
 *   - labwareId / pipetteId: ids differ per run; the tip rack and tube rack are told apart by well.
 *   - probe micro-moves (speed 5): compared as a count and an end position per sweep.
 *   - `aspirate` at a well location ≡ moveToWell(top, −depth) + aspirateInPlace (the runner mapping, §7.2).
 *   - a Movement Log quirk: in 63dfe4fd the first entry after five resumes was logged as a second copy
 *     of the pause (fixture.duplicatedPauses); each stands for at most one command, listed below.
 * waitForDuration IS compared: the delay steps' seconds against the run's own delays.
 *
 * The recordings and today's .py agree: no difference found between the run's
 * commands and what the current Wax_Filling_GEN7_ArmStage.py sends for them.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileArmWaxLine } from './index';
import { ASPIRATE_FLOW_UL_S, BLOWOUT_FLOW_UL_S, CART_DISPENSE_FLOW_UL_S, DRIP_BACK_FLOW_UL_S } from './constants';
import {
	collapseProbeSweeps,
	compareCommands,
	expandOt2,
	inputsFromFixture,
	normalizeRecording,
	recordedProbe,
	type GoldenFixture
} from './test-support/golden';

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../__fixtures__');
const fixtures: GoldenFixture[] = readdirSync(DIR)
	.filter((f) => /^golden-.*\.json$/.test(f))
	.sort()
	.map((f) => JSON.parse(readFileSync(resolve(DIR, f), 'utf8')));

const CTX = { compiledAt: '2026-12-04T00:00:00.000Z', compiledBy: 'golden', name: 'Golden' };

/** Recording entries each 'lost' marker stood for (see the header). */
const EXPECTED_LOST: Record<string, string[]> = {
	'63dfe4fd-0805-46bc-a327-771ddaac65f1': [
		'seq 85 ↔ ot2.c1.scan.lift (home)',
		'seq 89 ↔ ot2.c1.fill.b1.settle.top (moveToWell)',
		'seq 127 ↔ ot2.c2.scan.lift (home)'
	]
};

describe('golden comparison against recorded loops', () => {
	it('has the fixtures', () => {
		expect(fixtures.map((f) => f.runId.slice(0, 8)).sort()).toEqual(['2ed9b6e5', '435a399e', '63dfe4fd']);
	});

	for (const f of fixtures) {
		describe(`run ${f.runId.slice(0, 8)}`, () => {
			const { inputs, options, trackerTipIndex } = inputsFromFixture(f);
			const program = compileArmWaxLine(inputs, options, CTX);
			const probes = recordedProbe(f);
			const decisions = Object.fromEntries(Object.entries(f.decisions).map(([k, v]) => [Number(k), v])) as Record<number, 'fill' | 'skip'>;

			it('recorded one accepted probe, and the .py formula gives the adjust it reported', () => {
				expect(probes).toHaveLength(1);
				const { adjust } = expandOt2(program, { decisions, baseline: f.probe.baseline!, probes, trackerTipIndex });
				expect(adjust).toEqual({ x: f.probe.adjusts[0].x, y: f.probe.adjusts[0].y });
			});

			it('every OT-2 motion, liquid and tip command matches the recording', () => {
				const { commands } = expandOt2(program, { decisions, baseline: f.probe.baseline!, probes, trackerTipIndex });
				const expanded = collapseProbeSweeps(commands);
				const recorded = collapseProbeSweeps(normalizeRecording(f));
				const { problems, lostAbsorbed } = compareCommands(expanded, recorded);
				expect(problems).toEqual([]);
				expect(lostAbsorbed).toEqual(EXPECTED_LOST[f.runId] ?? []);
			});

			it('the recording shows exactly the flow rates the compiler uses', () => {
				const rates = (t: string) => [...new Set(f.commands.filter((c) => c.commandType === t).map((c) => c.params.flowRate))];
				expect(rates('aspirate')).toEqual([ASPIRATE_FLOW_UL_S]);
				expect(rates('dispenseInPlace')).toEqual([CART_DISPENSE_FLOW_UL_S]);
				expect(rates('dispense')).toEqual([DRIP_BACK_FLOW_UL_S]);
				expect(rates('blowout')).toEqual([BLOWOUT_FLOW_UL_S]);
			});

			it('the tube model and source volume are the ones the .py logged', () => {
				const msg = f.commands.map((c) => String(c.params?.message ?? '')).find((m) => m.startsWith('Calculated source volume'))!;
				const logged = Number(/: ([\d.]+)uL/.exec(msg)![1]);
				expect(program.setup.sourceVolume).toBeCloseTo(logged, 6);
				// A3 of the tube rack is 38.6 mm deep (top − bottom), its offset included in both.
				expect(program.setup.tubeModel.rimZ - program.setup.tubeModel.bottomZ).toBeCloseTo(38.6, 6);
			});
		});
	}
});
