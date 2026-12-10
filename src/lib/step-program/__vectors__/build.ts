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
import type { ArmAnimationInput, CompileInputs, ReagentCompileInputs } from '../compile';
import { compileArmReagentLine, compileArmWaxLine } from '../compile';
import reagentLabware from '../__fixtures__/reagent-labware-2026-07-29.json';
import { reagentOriginFromWax } from '$lib/robot-arm/stage-geometry';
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
	fluid: 'wax';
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

// ── reagent programs ────────────────────────────────────────────────────────

export interface ReagentVectorOptions {
	name: string;
	carts: number;
	chainGrab: boolean;
	finalHome: boolean;
	scanSource: 'ot2-scanner' | 'arm-chute';
	channels?: CompileInputs['channels'];
	tip?: CompileInputs['tip'];
	dispenseDepth?: number;
	maxTipAdjust?: number;
	cartCheck?: 'live' | 'prefetched';
}

/**
 * Reagent compile inputs: the newest wax fixture's robot, scan, calibrator
 * (x, y; z_cal the reagent .py's default 40.8 for the 200 µL tip) and tip
 * cursor; the reagent cart location derived from its wax cart
 * (reagentOriginFromWax, what the Stage page proposes); the real reagent racks
 * (__fixtures__/reagent-labware-2026-07-29.json) with zero rack offsets.
 */
export function reagentVectorInputs(o: Partial<ReagentVectorOptions> = {}): ReagentCompileInputs {
	const { inputs } = inputsFromFixture(NEWEST_FIXTURE);
	const c = inputs.cart;
	const origin = reagentOriginFromWax(c.x, c.y, c.z, c.rotationDeg);
	return {
		robot: inputs.robot,
		cart: { x: origin.x, y: origin.y, z: origin.z, rotationDeg: c.rotationDeg, holeOffsets: Array.from({ length: 12 }, () => ({ dx: 0, dy: 0, dz: 0 })) },
		scan: inputs.scan,
		dispenseDepth: o.dispenseDepth ?? -2,
		channels: o.channels ?? { c: true, b: true, a: true },
		calibrator: { ...inputs.calibrator, zCal: 40.8, maxTipAdjust: o.maxTipAdjust ?? inputs.calibrator.maxTipAdjust },
		useTipCalibration: true,
		tiprack: { loadName: reagentLabware.tiprack.loadName, definition: reagentLabware.tiprack.definition, offset: { x: 0, y: 0, z: 0 } },
		tuberack: { loadName: reagentLabware.tuberack.loadName, definition: reagentLabware.tuberack.definition, offset: { x: 0, y: 0, z: 0 } },
		tip: o.tip ?? inputs.tip,
		arm: VECTOR_ARM,
		sources: { fixture: NEWEST_FIXTURE.runId, labware: 'src/lib/step-program/__fixtures__/reagent-labware-2026-07-29.json', arm: 'synthetic (src/lib/step-program/__vectors__/build.ts)' }
	};
}

export function reagentVectorOptions(o: ReagentVectorOptions): CompileOptions {
	return {
		carts: o.carts,
		fluid: 'reagent',
		liftMode: 'home',
		finalHome: o.finalHome,
		chainGrab: o.chainGrab,
		scanSource: o.scanSource,
		lookahead: LOOKAHEAD_DEFAULT,
		...(o.cartCheck ? { cartCheck: o.cartCheck } : {})
	};
}

export function buildReagentVectorProgram(o: ReagentVectorOptions): StepProgram {
	return compileArmReagentLine(reagentVectorInputs(o), reagentVectorOptions(o), { ...CTX, name: o.name });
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
	/** A reagent program (compileArmReagentLine) instead of wax: options is then unused. */
	reagent?: ReagentVectorOptions;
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
	'wax-2cart-arm-chute': {
		about: '2 carts, wax, arm-chute scanner, no chainGrab (the grab waits for clear), final home on.',
		options: { ...base, name: 'Wax 2 Carts Arm Chute', carts: 2, chainGrab: false, scanSource: 'arm-chute', finalHome: true },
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
	'reagent-1cart-fill': {
		about: 'Reagent fill (Reagent_Filling_GEN7_ArmStage.py), 1 cart, all four reagents and three rows: four probed tips, one trip each, blow-out at the tube bottom + 2.4.',
		options: { ...base, name: 'Reagent 1 Cart', carts: 1 },
		reagent: { name: 'Reagent 1 Cart', carts: 1, chainGrab: true, finalHome: false, scanSource: 'ot2-scanner' },
		scenario: { decisions: { 1: 'fill' }, barcodes: { 1: UUID(1) }, baseline: RECORDED_BASELINE, probes: Array.from({ length: 4 }, () => RECORDED_PROBE), trackerTipIndex: 12 }
	},
	'reagent-3cart-fill-skip-fill': {
		about: 'Reagent fill, 3 carts, chainGrab; cart 2 skipped (its parked probed tip fills cart 3 first), final home on.',
		options: { ...base, name: 'Reagent 3 Carts', carts: 3 },
		reagent: { name: 'Reagent 3 Carts', carts: 3, chainGrab: true, finalHome: true, scanSource: 'ot2-scanner', tip: { firstTipIndex: 16, exact: false, refilled: false } },
		scenario: {
			decisions: { 1: 'fill', 2: 'skip', 3: 'fill' },
			barcodes: { 1: UUID(1), 2: UUID(2), 3: UUID(3) },
			baseline: RECORDED_BASELINE,
			probes: Array.from({ length: 8 }, () => RECORDED_PROBE),
			trackerTipIndex: 20
		}
	},
	'reagent-probe-retry': {
		about: 'Reagent fill, 1 cart: the first p300 tip is rejected (adjust over the limit): drop, next tip, probe again OK at the p300 start points.',
		options: { ...base, name: 'Reagent Probe Retry', carts: 1 },
		reagent: { name: 'Reagent Probe Retry', carts: 1, chainGrab: false, finalHome: false, scanSource: 'arm-chute' },
		scenario: {
			decisions: { 1: 'fill' },
			barcodes: { 1: UUID(1) },
			baseline: { x: -6, y: 1.2 },
			probes: [REJECTED_PROBE, ...Array.from({ length: 4 }, () => RECORDED_PROBE)],
			trackerTipIndex: 12
		}
	},
	'safe-height': {
		about: '2 carts, wax, Safe Travel Height 140 mm where no arm play can run alongside.',
		options: { ...base, name: 'Safe Height', carts: 2, liftMode: 'safeHeight' },
		scenario: { decisions: { 1: 'fill', 2: 'fill' }, barcodes: { 1: UUID(1), 2: UUID(2) }, baseline: RECORDED_BASELINE, probes: [RECORDED_PROBE], trackerTipIndex: 12 }
	}
};

export function buildVector(name: string): Vector {
	const spec = VECTOR_SPECS[name];
	const program = spec.reagent ? buildReagentVectorProgram(spec.reagent) : buildVectorProgram(spec.options);
	return { about: spec.about, program, scenario: spec.scenario, expected: simulate(program, spec.scenario) };
}

export function buildAllVectors(): Record<string, Vector> {
	return Object.fromEntries(Object.keys(VECTOR_SPECS).map((n) => [n, buildVector(n)]));
}
