/**
 * Shared vectors (STEP-PROGRAM-1 §12): Step Programs compiled by the real
 * compiler (compileArmWaxLine) from realistic inputs, simulated into
 * {program, scenario, expected} — the cross-language contract the OT-2
 * runner's tests replay (services/ot2-step-runner/tests/test_vectors.py).
 *
 * INPUTS. The calibration and run-time values of the newest golden fixture
 * (B07, 2026-11-19, run 2ed9b6e5: cart, scan, hole corrections, gate volumes,
 * calibrator, rack offsets, the real labware definitions, the BIMS tip
 * cursor), read through the golden test's own inputsFromFixture. The arm
 * animations are small synthetic move sets (VECTOR_ARM); the fail drops the
 * cart through the bottom trapdoor, so a fail play has fires.
 *
 * The check and simulator unit tests build their programs here too
 * (buildVectorProgram), so they test what the compiler really produces.
 *
 * Regenerate: UPDATE_VECTORS=1 npx vitest run --config tests/vitest.unit.config.ts src/lib/step-program/__vectors__
 */
import type { ArmAnimationInput, CompileInputs } from '../compile';
import { compileArmWaxLine } from '../compile';
import { LOOKAHEAD_DEFAULT } from '../compile/constants';
import { inputsFromFixture, recordedProbe, type GoldenFixture } from '../compile/test-support/golden';
import newestFixture from '../__fixtures__/golden-2ed9b6e5-7500-4656-9559-baddd8f42c6a.json';
import { simulate, type SimResult, type SimScenario } from '../simulate';
import type { CompileOptions, Point3, StepProgram } from '../types';

/** The newest recorded loop (2026-11-19): the source of every calibration value below. */
export const NEWEST_FIXTURE = newestFixture as unknown as GoldenFixture;

/** The Safe Travel Height the safe-height vector uses: above every zone top + 10 mm, below liftedZ. */
export const VECTOR_SAFE_TRAVEL_Z = 140;

const CTX = { compiledAt: '2026-12-04T00:00:00.000Z', compiledBy: 'vector-builder' };

// ── synthetic arm animations ────────────────────────────────────────────────

const HOME = [2048, 1500, 2500, 2000, 2048, 1800];
const OVER_STAGE = [2300, 1600, 2400, 2100, 2048, 2200];
const ON_STAGE = [2310, 1650, 2380, 2090, 2048, 2300];
const PARKED = [1800, 1500, 2600, 1900, 2048, 1800];
const OVER_CHUTE = [1600, 1550, 2550, 1950, 2048, 1900];

function kf(id: string, name: string, positions: number[], durationS: number, holdS = 0): ArmAnimationInput['keyframes'][number] {
	return { poseId: id, name, positions: [...positions], holdS, durationS, easing: 'ease' };
}

/** Grab at 20 Hz, withdraw and fail at 30 Hz: each animation composes at its own rate (§14.13). */
export const VECTOR_ARM: CompileInputs['arm'] = {
	grab: {
		kind: 'move_set',
		id: 'ms-grab',
		name: 'Grab Cart',
		rateHz: 20,
		keyframes: [kf('p-home', 'Home', HOME, 0), kf('p-over', 'Over Stage', OVER_STAGE, 1.2), kf('p-on', 'On Stage', ON_STAGE, 0.6, 0.2)]
	},
	withdraw: {
		kind: 'move_set',
		id: 'ms-withdraw',
		name: 'Withdraw Cart',
		rateHz: 30,
		keyframes: [kf('p-on', 'On Stage', ON_STAGE, 0), kf('p-over', 'Over Stage', OVER_STAGE, 0.6), kf('p-parked', 'Parked', PARKED, 1.0)]
	},
	fail: {
		kind: 'move_set',
		id: 'ms-fail',
		name: 'Fail Cart',
		rateHz: 30,
		keyframes: [
			kf('p-on', 'On Stage', ON_STAGE, 0),
			kf('p-chute', 'Over Chute', OVER_CHUTE, 1.0),
			{ poseId: '', name: 'Fire Bottom', positions: [], holdS: 0.3, durationS: 0, easing: 'ease', fire: { solenoid: 'A', pulseMs: 200 } },
			kf('p-parked', 'Parked', PARKED, 0.8)
		]
	},
	rateHz: 20
};

// ── programs ────────────────────────────────────────────────────────────────

export interface VectorProgramOptions {
	name: string;
	carts: number;
	fluid: 'wax' | 'dry';
	liftMode: 'home' | 'safeHeight';
	chainGrab: boolean;
	finalHome: boolean;
	scanSource: 'ot2-scanner' | 'arm-chute';
	/** Override the fixture's channels (rows X ← C, W ← B, V ← A). */
	channels?: CompileInputs['channels'];
	/** Override the fixture's BIMS tip cursor. */
	tip?: CompileInputs['tip'];
	tuberackOffset?: Point3;
	maxTipAdjust?: number;
}

/** The compile inputs: the newest fixture's values, the synthetic arm, and any override. */
export function vectorInputs(o: Partial<VectorProgramOptions> = {}): CompileInputs {
	const { inputs } = inputsFromFixture(NEWEST_FIXTURE);
	return {
		...inputs,
		channels: o.channels ?? inputs.channels,
		tip: o.tip ?? inputs.tip,
		tuberack: o.tuberackOffset ? { ...inputs.tuberack, offset: { ...o.tuberackOffset } } : inputs.tuberack,
		calibrator: o.maxTipAdjust !== undefined ? { ...inputs.calibrator, maxTipAdjust: o.maxTipAdjust } : inputs.calibrator,
		arm: VECTOR_ARM,
		sources: { fixture: NEWEST_FIXTURE.runId, arm: 'synthetic (src/lib/step-program/__vectors__/build.ts)' }
	};
}

export function vectorOptions(o: VectorProgramOptions): CompileOptions {
	return {
		carts: o.carts,
		fluid: o.fluid,
		liftMode: o.liftMode,
		...(o.liftMode === 'safeHeight' ? { safeTravelZ: VECTOR_SAFE_TRAVEL_Z } : {}),
		finalHome: o.finalHome,
		chainGrab: o.chainGrab,
		scanSource: o.scanSource,
		lookahead: LOOKAHEAD_DEFAULT
	};
}

export function buildVectorProgram(o: VectorProgramOptions): StepProgram {
	return compileArmWaxLine(vectorInputs(o), vectorOptions(o), { ...CTX, name: o.name });
}

// ── the vectors ─────────────────────────────────────────────────────────────

export interface Vector {
	about: string;
	program: StepProgram;
	scenario: SimScenario;
	expected: SimResult;
}

export interface VectorSpec {
	about: string;
	options: VectorProgramOptions;
	scenario: SimScenario;
	/** The run fails (expected.error starts with this) and ends with the Safe Stop. */
	fails?: string;
}

const base: Omit<VectorProgramOptions, 'name' | 'carts'> = {
	fluid: 'wax',
	liftMode: 'home',
	chainGrab: true,
	finalHome: false,
	scanSource: 'ot2-scanner'
};

const UUID = (n: number) => `0b6f1c2e-5d4a-4e8b-9c3f-7a1d2e3f40${String(n).padStart(2, '0')}`;
/** The probe the newest loop recorded (baseline −4.5, 1.2 → adjust −6.2, −1.0). */
export const RECORDED_PROBE = recordedProbe(NEWEST_FIXTURE)[0];
export const RECORDED_BASELINE = NEWEST_FIXTURE.probe.baseline ?? { x: 0, y: 0 };
/** A probe the .py rejects from a calibrator baseline of −6: adjust −10.6 over max_tip_adjust 10. */
export const REJECTED_PROBE = { xSteps: 45, ySteps: 20 };

export const VECTOR_SPECS: Record<string, VectorSpec> = {
	'wax-1cart-fill': {
		about: 'The newest recorded loop as a Step Program: 1 cart, wax, all three rows (3 batches), BIMS exact tip.',
		options: { ...base, name: 'Wax 1 Cart', carts: 1 },
		scenario: { decisions: { 1: 'fill' }, barcodes: { 1: UUID(1) }, baseline: RECORDED_BASELINE, probes: [RECORDED_PROBE], trackerTipIndex: 12 }
	},
	'wax-3cart-fill-skip-fill': {
		about: '3 carts, wax, chainGrab; cart 2 skipped (the fail play fires the bottom trapdoor). Tip from the robot tracker (20, past the BIMS cursor 16).',
		options: { ...base, name: 'Wax 3 Carts', carts: 3, tip: { firstTipIndex: 16, exact: false, refilled: false } },
		scenario: {
			decisions: { 1: 'fill', 2: 'skip', 3: 'fill' },
			barcodes: { 1: UUID(1), 2: UUID(2), 3: UUID(3) },
			baseline: RECORDED_BASELINE,
			probes: [RECORDED_PROBE],
			trackerTipIndex: 20
		}
	},
	'dry-2cart': {
		about: '2 carts, dry (the rehearsal: same moves, nothing drawn), arm-chute scanner, no chainGrab (the grab waits for clear), final home on.',
		options: { ...base, name: 'Dry 2 Carts', carts: 2, fluid: 'dry', chainGrab: false, scanSource: 'arm-chute', finalHome: true },
		scenario: { decisions: { 1: 'fill', 2: 'fill' }, barcodes: { 1: UUID(1), 2: UUID(2) }, baseline: RECORDED_BASELINE, probes: [RECORDED_PROBE], trackerTipIndex: 0 }
	},
	'probe-retry': {
		about: 'The first tip is rejected (adjust -10.6 over the 10 mm limit): drop, next tip, probe again OK.',
		options: { ...base, name: 'Probe Retry', carts: 1 },
		scenario: { decisions: { 1: 'fill' }, barcodes: { 1: UUID(1) }, baseline: { x: -6, y: 1.2 }, probes: [REJECTED_PROBE, RECORDED_PROBE], trackerTipIndex: 12 }
	},
	'probe-no-tip': {
		about: 'No limit reached on the first probe: hover at the calibrator (No Tip Detected), Resume re-probes OK.',
		options: { ...base, name: 'Probe No Tip', carts: 1 },
		scenario: { decisions: { 1: 'fill' }, barcodes: { 1: UUID(1) }, baseline: RECORDED_BASELINE, probes: [{ xSteps: null, ySteps: null }, RECORDED_PROBE], trackerTipIndex: 12 }
	},
	'probe-rejected-twice': {
		about: 'Both tips rejected: the run fails with the .py message, then the Safe Stop (lift, tube top, lift, drop tip, home).',
		options: { ...base, name: 'Probe Rejected Twice', carts: 1 },
		scenario: { decisions: { 1: 'fill' }, barcodes: { 1: UUID(1) }, baseline: { x: -6, y: 1.2 }, probes: [REJECTED_PROBE, REJECTED_PROBE], trackerTipIndex: 12 },
		fails: 'Tip calibration REJECTED twice'
	},
	'safe-height': {
		about: '2 carts, wax, Safe Travel Height 140 mm where no arm play can run alongside.',
		options: { ...base, name: 'Safe Height', carts: 2, liftMode: 'safeHeight' },
		scenario: { decisions: { 1: 'fill', 2: 'fill' }, barcodes: { 1: UUID(1), 2: UUID(2) }, baseline: RECORDED_BASELINE, probes: [RECORDED_PROBE], trackerTipIndex: 12 }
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
