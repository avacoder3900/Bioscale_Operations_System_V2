/**
 * The golden comparison (STEP-PROGRAM-1 §6.7): compile a program from the
 * inputs a real recorded loop ran with, simulate() it with the decisions and
 * the probe outcome that loop recorded, and require every OT-2 motion, liquid
 * and tip command to match what the robot recorded: commandType, coordinates
 * ±0.01 mm, volumes / flow rates / speeds ±1e-6.
 *
 * Fixtures (scripts/step-program/export-golden.ts, read-only export):
 *   63dfe4fd  B07 2026-11-09  2 carts: fill + SKIP, channel C, tip rack refilled (the spec's pick)
 *   435a399e  B07 2026-11-06  2 carts: fill + fill, channel A, V2 hole correction
 *   2ed9b6e5  B07 2026-11-19  1 cart, all three channels (3 batches), CALIB-5 rack offsets, BIMS exact tip
 *
 * The expansion is simulate() (../simulate), the reference the runner's vectors use.
 *
 * ALLOWED DIFFERENCES (spec §6.7, §14), each with its reason:
 *   - comment / waitForResume: the protocol mode's BIMS handshake; a Step Program has none.
 *   - loadLabware / loadPipette / reloadLabware: run setup; the runner loads with its own ids.
 *   - labwareId / pipetteId: ids differ per run; the tip rack and tube rack are told apart by well.
 *   - probe micro-moves (speed 5): compared as a count and an end position per sweep.
 *   - §14.6: the lift between the scan position and the first settle of a filled cart
 *     (ot2.c<i>.fill.b1.settle.lift). The .py moves there without one; the step mode adds a
 *     full Z home because the lift rule wins. Exactly one per filled cart, then left out.
 *   - the recording's first command, a full home: a Step Program has no start home (2026-12-08);
 *     the runner homes in its setup only when something changed since the last clean run.
 *     The program starts with its lift. The final home stays: these fixtures compile with finalHome on.
 *   - waitForDuration: the runner sleeps locally, so simulate() sends no robot command for a
 *     delay step. It is still compared: each simulated delay step stands in its place in the
 *     order as a waitForDuration of its seconds.
 *   - a Movement Log quirk: in 63dfe4fd the first entry after five resumes was logged as a second copy
 *     of the pause (fixture.duplicatedPauses); each stands for at most one command, listed below.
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
import { simulate, type SimResult, type SimScenario } from '../simulate';
import { checkProgram } from '../check';
import type { Step, StepProgram } from '../types';
import {
	collapseProbeSweeps,
	compareCommands,
	inputsFromFixture,
	normalizeRecording,
	recordedProbe,
	dropProbeRise,
	type Cmd,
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

/** §14.6: the extra lift per filled cart (an allowed difference). */
const EXTRA_LIFT = /^ot2\.c\d+\.fill\.b1\.settle\.lift$/;

function stepsById(p: StepProgram): Map<string, Step> {
	const m = new Map<string, Step>();
	const visit = (steps: Step[]) => {
		for (const s of steps) {
			m.set(s.id, s);
			if (s.type === 'ifDecision') {
				visit(s.fill);
				visit(s.skip);
			}
		}
	};
	visit(p.tracks.ot2);
	return m;
}

/**
 * The simulated OT-2 commands in run order, each delay step put in its place
 * as a waitForDuration (the timeline gives the order), and the §14.6 lifts set aside.
 */
function simulatedCommands(p: StepProgram, sim: SimResult): { commands: Cmd[]; extraLifts: string[] } {
	const steps = stepsById(p);
	const byStep = new Map<string, Cmd[]>();
	for (const c of sim.ot2) {
		const list = byStep.get(c.stepId) ?? [];
		list.push({ commandType: c.commandType, params: c.params, from: c.stepId });
		byStep.set(c.stepId, list);
	}
	const commands: Cmd[] = [];
	const extraLifts: string[] = [];
	for (const t of sim.timeline) {
		if (t.track !== 'ot2') continue;
		const s = steps.get(t.stepId);
		if (s?.type === 'delay') commands.push({ commandType: 'waitForDuration', params: { seconds: s.seconds }, from: s.id });
		for (const c of byStep.get(t.stepId) ?? []) {
			if (EXTRA_LIFT.test(c.from)) extraLifts.push(`${c.from} (${c.commandType} ${JSON.stringify(c.params)})`);
			else commands.push(c);
		}
		byStep.delete(t.stepId);
	}
	if (byStep.size) throw new Error(`simulated commands outside the timeline: ${[...byStep.keys()].join(', ')}`);
	return { commands, extraLifts };
}

/** The recording less its first command, the .py's start home (an allowed difference, see the header). */
function withoutStartHome(cmds: Cmd[]): Cmd[] {
	const [first, ...rest] = cmds;
	expect(first?.commandType).toBe('home');
	expect(first?.params?.axes).toBeUndefined();
	return rest;
}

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
			const barcodes = Object.fromEntries(Object.entries(f.barcodes ?? {}).map(([k, v]) => [Number(k), v ?? '']));
			const scenario: SimScenario = { decisions, barcodes, baseline: f.probe.baseline!, probes, trackerTipIndex };
			const sim = simulate(program, scenario);

			it('the compiled program passes the safety check and simulates cleanly', () => {
				expect(checkProgram(program, { checkedAt: CTX.compiledAt }).errors).toEqual([]);
				expect(sim.error).toBeNull();
			});

			it('recorded one accepted probe, and the .py formula gives the adjust it reported', () => {
				expect(probes).toHaveLength(1);
				expect(sim.finalVars.adjust).toEqual({ x: f.probe.adjusts[0].x, y: f.probe.adjusts[0].y });
			});

			it('every OT-2 motion, liquid and tip command matches the recording', () => {
				const { commands, extraLifts } = simulatedCommands(program, sim);
				const filled = Object.values(decisions).filter((d) => d === 'fill').length;
				expect(extraLifts).toHaveLength(filled);
				for (const l of extraLifts) expect(l).toMatch(/\(home \{"axes":\["rightZ"\]\}\)$/);
				// The Step Program rises straight up before each hop (2026-12-08); the .py hops diagonally in one move.
				const expanded = collapseProbeSweeps(commands.filter((c) => !c.from.endsWith('.rise')));
				const recorded = collapseProbeSweeps(dropProbeRise(withoutStartHome(normalizeRecording(f))));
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
