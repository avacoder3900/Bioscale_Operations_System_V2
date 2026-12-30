/**
 * The reagent golden (STEP-PROGRAM-1 §14.24): compile a reagent program from
 * the run-time parameters Reagent_Filling_GEN7_ArmStage.py ran with, simulate()
 * it with the same decisions and probe outcomes, and require every OT-2 motion,
 * liquid and tip command to match what the .py sent: commandType, coordinates
 * ±0.01 mm, volumes / flow rates / speeds ±1e-6.
 *
 * No reagent arm loop has been recorded on a robot yet, so the "recording" is
 * the .py's own run() driven against a fake Opentrons context
 * (protocols/tests/reagent_golden.py, fixtures __fixtures__/reagent-golden-*.json).
 * `python -I protocols/tests/reagent_golden.py` fails when the .py has changed
 * since the fixtures were written.
 *
 * ALLOWED DIFFERENCES, each with its reason:
 *   - comment / waitForResume: the protocol mode's BIMS handshake; a Step Program has none.
 *   - the probe exit: the .py retracts to (cal_x, cal_y) and rises 20 mm before its lift;
 *     the Step Program leaves like wax, at (cal_x + 2, cal_y + 1), then lifts (2026-12-10).
 *   - one blow-out per trip: the .py blows out twice into the tube on a one-trip reagent
 *     (its `ti + 1 < len(trips) or len(trips) == 1`); the second, from an empty tip, moves no liquid.
 *   - the end: after the last cart's park the .py lifts and goes back to the same tube top
 *     before it homes; the Step Program is already there and goes straight to the lift / home.
 *   - waitForDuration: the runner sleeps locally; each simulated delay step stands in its
 *     place in the order as a waitForDuration of its seconds.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileArmReagentLine, type ReagentCompileInputs } from './index';
import { simulate, type SimResult, type SimScenario } from '../simulate';
import { checkProgram } from '../check';
import type { CompileOptions, Step, StepProgram } from '../types';
import { collapseProbeSweeps, compareCommands, dropProbeRise, FAKE_ARM, normalizeRecording, type Cmd, type GoldenFixture } from './test-support/golden';
import reagentLabware from '../__fixtures__/reagent-labware-2026-07-29.json';

interface ReagentGoldenFixture {
	name: string;
	runTimeParameters: Record<string, any>;
	decisions: Record<string, 'fill' | 'skip'>;
	barcodes: Record<string, string>;
	probe: { baseline: { x: number; y: number }; scenario: { xSteps: number | null; ySteps: number | null }[]; accepted: string[] };
	trackerTipIndex: number;
	commands: GoldenFixture['commands'];
}

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../__fixtures__');
const fixtures: ReagentGoldenFixture[] = readdirSync(DIR)
	.filter((f) => /^reagent-golden-.*\.json$/.test(f))
	.sort()
	.map((f) => JSON.parse(readFileSync(resolve(DIR, f), 'utf8')));

const CTX = { compiledAt: '2026-12-10T00:00:00.000Z', compiledBy: 'golden', name: 'Reagent Golden' };

function inputsFrom(f: ReagentGoldenFixture): { inputs: ReagentCompileInputs; options: CompileOptions } {
	const p = f.runTimeParameters;
	const n = (k: string) => Number(p[k]);
	const holeOffsets = Array.from({ length: 12 }, (_, i) => {
		const k = String(i + 1).padStart(2, '0');
		return { dx: n(`hole_${k}_dx`), dy: n(`hole_${k}_dy`), dz: n(`hole_${k}_dz`) };
	});
	const rack = (k: 'tip' | 'tube') => ({ x: n('offset_x') + n(`${k}rack_offset_x`), y: n('offset_y') + n(`${k}rack_offset_y`), z: n('offset_z') + n(`${k}rack_offset_z`) });
	const bims = n('bims_next_tip_index');
	const inputs: ReagentCompileInputs = {
		robot: { id: 'robot', name: 'Robot', slot: '' },
		cart: { x: n('arm_cart_x'), y: n('arm_cart_y'), z: n('arm_cart_z'), rotationDeg: n('arm_cart_rotation_deg'), holeOffsets },
		scan: { x: n('arm_scan_x'), y: n('arm_scan_y'), z: n('arm_scan_z') },
		dispenseDepth: n('dispense_depth'),
		channels: { c: !!p.row_pattern_0, b: !!p.row_pattern_1, a: !!p.row_pattern_2 },
		calibrator: { x: n('cal_x'), y: n('cal_y'), zCal: n('z_cal'), maxTipAdjust: n('max_tip_adjust'), minTipClearance: n('min_tip_clearance') },
		useTipCalibration: !!p.use_tip_calibration,
		tiprack: { loadName: reagentLabware.tiprack.loadName, definition: reagentLabware.tiprack.definition, offset: rack('tip') },
		tuberack: { loadName: reagentLabware.tuberack.loadName, definition: reagentLabware.tuberack.definition, offset: rack('tube') },
		tip: { firstTipIndex: Math.max(0, bims), exact: !!p.bims_tip_exact && bims >= 0, refilled: !!p.tiprack_refilled },
		arm: FAKE_ARM,
		sources: { golden: f.name }
	};
	const options: CompileOptions = {
		carts: n('cartridges'),
		fluid: 'reagent',
		liftMode: 'home',
		finalHome: true,
		chainGrab: true,
		scanSource: 'ot2-scanner',
		lookahead: 1
	};
	return { inputs, options };
}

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

/** The simulated OT-2 commands in run order, each delay step put in its place as a waitForDuration. */
function simulatedCommands(p: StepProgram, sim: SimResult): Cmd[] {
	const steps = stepsById(p);
	const byStep = new Map<string, Cmd[]>();
	for (const c of sim.ot2) {
		const list = byStep.get(c.stepId) ?? [];
		list.push({ commandType: c.commandType, params: c.params, from: c.stepId });
		byStep.set(c.stepId, list);
	}
	const out: Cmd[] = [];
	for (const t of sim.timeline) {
		if (t.track !== 'ot2') continue;
		const s = steps.get(t.stepId);
		if (s?.type === 'delay') out.push({ commandType: 'waitForDuration', params: { seconds: s.seconds }, from: s.id });
		out.push(...(byStep.get(t.stepId) ?? []));
		byStep.delete(t.stepId);
	}
	if (byStep.size) throw new Error(`simulated commands outside the timeline: ${[...byStep.keys()].join(', ')}`);
	return out;
}

/** The .py's probe retract to (cal_x, cal_y, z_cal) becomes the wax exit (cal_x + 2, cal_y + 1). Returns how many. */
function moveProbeExit(cmds: Cmd[], cal: { x: number; y: number; z: number }): number {
	let n = 0;
	for (const c of cmds) {
		const k = c.params.coordinates;
		if (c.commandType === 'moveToCoordinates' && c.params.speed === 20 && c.params.forceDirect && k.x === cal.x && k.y === cal.y && k.z === cal.z) {
			c.params = { ...c.params, coordinates: { x: cal.x + 2, y: cal.y + 1, z: cal.z } };
			n += 1;
		}
	}
	return n;
}

/** The .py's second blow-out of a one-trip reagent (same well, straight after the first). Returns how many. */
function dropSecondBlowOut(cmds: Cmd[]): { cmds: Cmd[]; dropped: number } {
	const out = cmds.filter((c, i) => !(c.commandType === 'blowout' && cmds[i - 1]?.commandType === 'blowout' && cmds[i - 1].params.wellName === c.params.wellName));
	return { cmds: out, dropped: cmds.length - out.length };
}

/** finish(): lift + the tube top again, right after the last park's lift + tube top. */
function dropFinishReturn(cmds: Cmd[]): Cmd[] {
	const i = cmds.map((c) => c.commandType).lastIndexOf('moveToWell');
	expect(cmds[i - 1].commandType).toBe('home');
	expect(cmds[i - 2].commandType).toBe('moveToWell');
	expect(cmds[i].params).toEqual(cmds[i - 2].params);
	return [...cmds.slice(0, i - 1), ...cmds.slice(i + 1)];
}

describe('reagent golden: Reagent_Filling_GEN7_ArmStage.py against a fake context', () => {
	it('has the fixtures', () => {
		expect(fixtures.map((f) => f.name).sort()).toEqual(['channels-retry-skip', 'fill-skip-fill']);
	});

	for (const f of fixtures) {
		describe(f.name, () => {
			const { inputs, options } = inputsFrom(f);
			const program = compileArmReagentLine(inputs, options, CTX);
			const decisions = Object.fromEntries(Object.entries(f.decisions).map(([k, v]) => [Number(k), v])) as Record<number, 'fill' | 'skip'>;
			const barcodes = Object.fromEntries(Object.entries(f.barcodes).map(([k, v]) => [Number(k), v]));
			// The harness's calibrator repeats its last outcome; simulate() takes one per probe.
			const sweeps = f.commands.filter((c) => c.commandType === 'moveToCoordinates' && c.params.speed === 20 && c.params.coordinates.y === f.runTimeParameters.cal_y - 7).length;
			const probes = Array.from({ length: sweeps }, (_, i) => f.probe.scenario[Math.min(i, f.probe.scenario.length - 1)]);
			const scenario: SimScenario = { decisions, barcodes, baseline: f.probe.baseline, probes, trackerTipIndex: f.trackerTipIndex };
			const sim = simulate(program, scenario);

			it('the compiled program passes the safety check and simulates cleanly', () => {
				expect(checkProgram(program, { checkedAt: CTX.compiledAt }).errors).toEqual([]);
				expect(sim.error).toBeNull();
			});

			it('the last accepted probe gives the adjust the .py reported', () => {
				const last = f.probe.accepted[f.probe.accepted.length - 1];
				const m = /adjust x=(-?[\d.]+), y=(-?[\d.]+)/.exec(last)!;
				expect(sim.finalVars.adjust).toEqual({ x: Number(m[1]), y: Number(m[2]) });
			});

			it('every OT-2 motion, liquid and tip command matches the .py', () => {
				const expanded = collapseProbeSweeps(simulatedCommands(program, sim));
				const p = f.runTimeParameters;
				const recordedAll = dropProbeRise(normalizeRecording(f as unknown as GoldenFixture));
				const moved = moveProbeExit(recordedAll, { x: p.cal_x, y: p.cal_y, z: p.z_cal });
				expect(moved).toBe(probes.length);
				const { cmds, dropped } = dropSecondBlowOut(recordedAll);
				const filled = Object.values(decisions).filter((d) => d === 'fill').length;
				const reagentsPerCart = 4;
				expect(dropped).toBe(filled * reagentsPerCart);
				const recorded = collapseProbeSweeps(dropFinishReturn(cmds));
				const { problems } = compareCommands(expanded, recorded);
				expect(problems).toEqual([]);
			});
		});
	}
});
