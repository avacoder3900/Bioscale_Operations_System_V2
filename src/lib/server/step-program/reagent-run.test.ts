/**
 * Reagent Step Program runs on the BIMS side (STEP-PROGRAM-1 §14.24) against
 * the in-memory database: the Run card's Start with Fill = Reagent, what a
 * reagent start creates and refuses, the runner wire (check-cart, events,
 * tips, assignment, the end) for a reagent run, and the three Setup options a
 * reagent run honours exactly as a wax run does: Channels To Fill (the
 * compiler), Accept Any Barcode, Skip Tip Calibration Error. The compilers,
 * the input resolvers and the reagent cart effects are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
	settings: {} as Record<string, any>,
	robots: new Map<string, any>(),
	start: { fields: {} } as { fields: Record<string, unknown> } | { error: string },
	problem: null as null | string,
	onRun: new Set<string>(),
	attach: [] as { barcode: string; reagentRunId: string }[],
	late: [] as { barcode: string; reagentRunId: string }[],
	finalize: [] as any[],
	waxFinalize: [] as any[],
	lotChecks: 0,
	cleared: [] as [string, string][]
}));

const baseSettings = () => ({
	robotId: 'robot-b14',
	fillKind: 'reagent',
	assayTypeId: 'assay-1',
	isResearch: false,
	fillLotId: null,
	scanPresenceOnly: false,
	testMode: false,
	skipTipCalError: false,
	cartPosition: 3,
	waxSourceLot: 'WAX-LOT-7',
	channels: { a: true, b: true, c: true }
});

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('./__tests__/fake-db');
	return {
		connectDB: async () => {},
		generateId: (() => {
			let n = 0;
			return (size?: number) => `id${++n}`.slice(0, size ?? 99);
		})(),
		...fakeModels(['StepProgram', 'StepProgramRun', 'StepProgramRunner', 'RobotSoftwareVersion', 'ArmWaxFillSettings', 'WaxFillingRun', 'ReagentBatchRecord', 'RobotArmMove', 'AuditLog', 'OpentronsRobot', 'CartridgeRecord', 'BimsAnomaly'])
	};
});
vi.mock('$lib/server/arm-wax-fill', () => ({ getSettings: async () => ({ ...h.settings }) }));
vi.mock('$lib/server/opentrons/proxy', () => ({
	getRobot: async (id: string) => h.robots.get(id) ?? null,
	bridgeDeviceIdForRobot: () => 'ot2-b14-bridge'
}));
vi.mock('$lib/server/manufacturing/resource-locks', () => ({ findRobotConflict: async () => null }));
vi.mock('$lib/server/manufacturing/wax-lots', () => ({
	waxLotProblem: async () => {
		h.lotChecks++;
		return null;
	}
}));
vi.mock('$lib/server/opentrons/tip-cursor', () => ({
	nextStudioTipWell: async () => ({ well: 'F1', index: 5, source: 'run', at: null }),
	profileForTiprack: (n: string) => (/20ul/i.test(n) ? 'wax' : 'reagent'),
	clearManualTip: vi.fn(async (robotId: string, profile: string) => {
		h.cleared.push([robotId, profile]);
	})
}));
vi.mock('$lib/server/robot-arm-motion', () => ({
	ArmMotionBusy: class extends Error {},
	claimArmMotion: async () => {},
	releaseArmMotion: async () => {}
}));
vi.mock('$lib/server/services/robot-link/resolve-robot', () => ({ robotIdForDevice: async () => null }));
vi.mock('./inputs', () => ({
	resolveCompileInputs: vi.fn(async () => ({ kind: 'wax inputs' })),
	resolveReagentCompileInputs: vi.fn(async () => ({ kind: 'reagent inputs' }))
}));
vi.mock('$lib/step-program/compile', () => ({ compileArmWaxLine: vi.fn(), compileArmReagentLine: vi.fn() }));
vi.mock('$lib/step-program/check', () => ({ checkProgram: vi.fn() }));
vi.mock('./cart-effects', () => {
	class AttachError extends Error {}
	return {
		AttachError,
		cartScanProblem: vi.fn(async () => null),
		bucketRefusal: vi.fn(async () => null),
		bucketRefusedBarcodes: vi.fn(async () => new Set()),
		attachCart: vi.fn(async () => {
			throw new Error('attachCart must not be called for a reagent run');
		}),
		recordLateFill: vi.fn(async () => {
			throw new Error('recordLateFill must not be called for a reagent run');
		}),
		finalizeWaxRun: vi.fn(async (_u: unknown, f: unknown) => {
			h.waxFinalize.push(f);
			return { waxRun: null };
		})
	};
});
vi.mock('./reagent-effects', async () => {
	const { AttachError } = await import('./cart-effects');
	return {
		REAGENT_ELIGIBLE_STATUSES: ['wax_filled', 'wax_ready'],
		reagentRepeatReason: (b: string) => `Cartridge ${b} is already on this reagent run.`,
		reagentStartRecord: vi.fn(async () => h.start),
		reagentCartProblem: vi.fn(async () => h.problem),
		onReagentRun: vi.fn(async (_id: string, b: string) => h.onRun.has(b)),
		attachReagentCart: vi.fn(async (_run: unknown, reagentRunId: string, barcode: string) => {
			if (h.problem) throw new AttachError(h.problem);
			h.attach.push({ barcode, reagentRunId });
			h.onRun.add(barcode);
		}),
		recordLateReagentFill: vi.fn(async (_u: unknown, _run: unknown, reagentRunId: string, barcode: string) => {
			h.late.push({ barcode, reagentRunId });
			return { advanced: 1 };
		}),
		finalizeReagentStepRun: vi.fn(async (_u: unknown, f: unknown) => {
			h.finalize.push(f);
			return { reagentRun: 'rb' };
		})
	};
});

import * as db from '$lib/server/db';
import type { FakeModel } from './__tests__/fake-db';
import { compileArmReagentLine, compileArmWaxLine } from '$lib/step-program/compile';
import { checkProgram } from '$lib/step-program/check';
import { resolveReagentCompileInputs } from './inputs';
import { tinyProgram } from './__tests__/program-fixture';
import { StepProgramError, runnerAssignment, runnerCheckCart, runnerEvents, runnerAtLeast, saveStepRunOptions, startStepRun, startStepRunFromSetup } from './service';
import { stampOf } from './common';
import { buildCartSnapshot, liveCartVerdict } from './prefetch';
import type { StepProgram } from '$lib/step-program/types';

const M = db as unknown as Record<string, FakeModel>;
const USER = { _id: 'u1', username: 'alejandro' };
const DEVICE = 'ot2-b14-steprunner';
const OK_CHECK = { ok: true, errors: [], warnings: [], checkerVersion: 't', checkedAt: '', summary: { tipsWorstCase: 1, waxNeededUl: 1, plannedSeconds: { ot2: 1, arm: 1 }, steps: { ot2: 1, arm: 1 } } };

function reagentProgram(): StepProgram {
	const p = tinyProgram();
	p.meta = { ...p.meta, kind: 'arm-reagent-line', fluid: 'reagent' };
	p.setup.pipette = { name: 'p300_single_gen2', mount: 'left' };
	p.setup.labware[0] = { ...p.setup.labware[0], loadName: 'cosmas_and_damian_biotix_96_200ul_tiprack' };
	return p;
}

function seedReagentProgram() {
	const programJson = JSON.stringify(reagentProgram());
	M.StepProgram.reset([
		{
			_id: 'prog1',
			name: 'Reagent 2 Carts',
			robot: { _id: 'robot-b14', name: 'OT-2 B14', slot: 'b14' },
			fluid: 'reagent',
			carts: 2,
			options: { carts: 2, fluid: 'reagent', liftMode: 'home', finalHome: false, chainGrab: true, scanSource: 'ot2-scanner', lookahead: 3 },
			programJson,
			stamp: stampOf(programJson),
			check: OK_CHECK,
			version: 1,
			archived: false
		}
	]);
}

const runner = (version = 'ot2-step-runner/0.7.0') =>
	M.StepProgramRunner.reset([{ _id: DEVICE, robotId: 'robot-b14', lastSeenAt: new Date(), version, robot: {}, armLink: { up: true } }]);

function seedReagentRun(over: Record<string, unknown> = {}) {
	M.StepProgramRun.reset([
		{
			_id: 'r1',
			robot: { _id: 'robot-b14', name: 'OT-2 B14' },
			deviceId: DEVICE,
			status: 'running',
			fluid: 'reagent',
			carts: 2,
			scanPresenceOnly: false,
			testMode: false,
			skipTipCalError: false,
			cartPosition: 3,
			control: [],
			controlSeq: 0,
			cartOutcomes: [{ cart: 1 }, { cart: 2 }],
			current: { ot2: null, arm: null },
			eventCount: 0,
			lastEventSeq: 0,
			waxRunId: null,
			reagentRunId: 'rb1',
			programJson: JSON.stringify(reagentProgram()),
			stamp: 'abc',
			tiprackRefilled: false,
			startedAt: new Date(),
			...over
		}
	]);
	M.ReagentBatchRecord.reset([{ _id: 'rb1', status: 'Loading', robot: { _id: 'robot-b14', name: 'OT-2 B14' }, cartridgesFilled: [] }]);
}

const ev = (seq: number, kind: string, detail: Record<string, unknown> = {}) => ({
	seq,
	at: new Date(Date.UTC(2026, 11, 10, 12, 0, seq)).toISOString(),
	track: 'runner',
	stepId: null,
	kind,
	ok: true,
	detail
});

async function refusal(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		if (e instanceof StepProgramError) return `${e.status} ${e.message}`;
		throw e;
	}
	return 'no refusal';
}

beforeEach(() => {
	for (const m of Object.values(M)) if (m && typeof (m as FakeModel).reset === 'function') (m as FakeModel).reset();
	h.settings = baseSettings();
	h.robots = new Map([['robot-b14', { _id: 'robot-b14', name: 'OT-2 B14' }]]);
	h.start = { fields: { assayType: { _id: 'assay-1', name: 'Cortisol', skuCode: 'CRT' }, isResearch: false, fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', reagentLotId: 'rl1', reagentLotNumber: 'RL-9', fillLotSelectedAt: new Date() } };
	h.problem = null;
	h.onRun = new Set();
	h.attach = [];
	h.late = [];
	h.finalize = [];
	h.waxFinalize = [];
	h.lotChecks = 0;
	h.cleared = [];
	vi.mocked(compileArmWaxLine).mockReset();
	vi.mocked(compileArmReagentLine).mockReset();
	vi.mocked(checkProgram).mockReset();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('runnerAtLeast', () => {
	it('reads the version the runner reports on its heartbeat', () => {
		expect(runnerAtLeast('ot2-step-runner/0.7.0', [0, 7, 0])).toBe(true);
		expect(runnerAtLeast('ot2-step-runner/0.10.1', [0, 7, 0])).toBe(true);
		expect(runnerAtLeast('ot2-step-runner/1.0.0', [0, 7, 0])).toBe(true);
		expect(runnerAtLeast('ot2-step-runner/0.6.3', [0, 7, 0])).toBe(false);
		expect(runnerAtLeast(null, [0, 7, 0])).toBe(false);
	});
});

describe('the Run card Start with Fill = Reagent', () => {
	it('compiles the reagent program from Setup: the reagent resolver and compiler, Lift To Z Home whatever Lift Mode says', async () => {
		M.ArmWaxFillSettings.reset([{ _id: 'default' }]);
		await saveStepRunOptions(USER, { cartCheck: 'prefetched', cartCheckMaxAgeS: '1800', liftMode: 'safeHeight', safeTravelZ: '142', rowsPerTrip: '2' });
		vi.mocked(compileArmReagentLine).mockReturnValue(reagentProgram());
		vi.mocked(checkProgram).mockReturnValue({ ...OK_CHECK, ok: false, errors: [{ rule: 'bounds', stepId: null, message: 'Stop Here' }] } as any);
		expect(await refusal(startStepRunFromSetup(USER, { robotId: 'robot-b14', carts: 2, tiprackRefilled: false }))).toBe('409 Check Failed: Stop Here');
		expect(compileArmWaxLine).not.toHaveBeenCalled();
		expect(resolveReagentCompileInputs).toHaveBeenCalled();
		const row = M.StepProgram.all()[0];
		expect(row).toMatchObject({ name: 'Reagent 2 Carts', fluid: 'reagent' });
		expect(row.options).toMatchObject({ carts: 2, fluid: 'reagent', liftMode: 'home', finalHome: false, chainGrab: true, scanSource: 'ot2-scanner', lookahead: 3, cartCheck: 'prefetched', cartCheckMaxAgeS: 1800 });
		expect(row.options.safeTravelZ).toBeUndefined();
		expect(row.options.rowsPerTrip).toBeUndefined();
	});
	it('a wax Setup still compiles wax', async () => {
		h.settings.fillKind = 'wax';
		M.ArmWaxFillSettings.reset([{ _id: 'default' }]);
		vi.mocked(compileArmWaxLine).mockReturnValue(tinyProgram());
		vi.mocked(checkProgram).mockReturnValue({ ...OK_CHECK, ok: false, errors: [{ rule: 'bounds', stepId: null, message: 'Stop Here' }] } as any);
		await refusal(startStepRunFromSetup(USER, { robotId: 'robot-b14', carts: 1, tiprackRefilled: false }));
		expect(compileArmReagentLine).not.toHaveBeenCalled();
		expect(M.StepProgram.all()[0].options).toMatchObject({ fluid: 'wax' });
	});
});

describe('startStepRun of a reagent program', () => {
	const start = () => startStepRun(USER, { programId: 'prog1', tiprackRefilled: false });

	it('refuses a runner older than 0.7.0, before anything is claimed', async () => {
		seedReagentProgram();
		runner('ot2-step-runner/0.6.3');
		expect(await refusal(start())).toBe('409 Runner Must Be 0.7.0 Or Newer For Reagent');
		expect(M.StepProgramRun.all()).toHaveLength(0);
		expect(M.ReagentBatchRecord.all()).toHaveLength(0);
	});
	it('refuses what the reagent record check refuses (no assay, a closed fill lot), creating nothing', async () => {
		seedReagentProgram();
		runner();
		h.start = { error: 'Fill Lot Not Open' };
		expect(await refusal(start())).toBe('409 Fill Lot Not Open');
		expect(M.StepProgramRun.all()).toHaveLength(0);
		expect(M.ReagentBatchRecord.all()).toHaveLength(0);
	});
	it('creates the ReagentBatchRecord (Loading, the assay and fill lot, the tip before) and the run; no wax run, no wax lot, no test mode', async () => {
		seedReagentProgram();
		runner();
		h.settings.testMode = true;
		h.settings.skipTipCalError = true;
		const v = await start();
		expect(v).toMatchObject({ status: 'queued', fluid: 'reagent', carts: 2, waxRunId: null, waxSourceLot: null });
		expect(v.reagentRunId).toBeTruthy();
		const run = M.StepProgramRun.get(v._id)!;
		expect(run).toMatchObject({ fluid: 'reagent', reagentRunId: v.reagentRunId, waxRunId: null, testMode: false, skipTipCalError: true, cartPosition: 3 });
		const rb = M.ReagentBatchRecord.get(v.reagentRunId!)!;
		expect(rb).toMatchObject({
			status: 'Loading',
			robot: { _id: 'robot-b14' },
			assayType: { _id: 'assay-1', name: 'Cortisol' },
			isResearch: false,
			fillLotId: 'fl1',
			fillLotNumber: 'FL-20261210-001',
			reagentLotNumber: 'RL-9',
			plannedCartridgeCount: 2,
			cartridgesFilled: [],
			armReagentFill: { stepProgramRunId: v._id, experimental: true }
		});
		expect(rb.pipetteTipState.before.nextTipIndex).toBe(5);
		expect(M.WaxFillingRun.all()).toHaveLength(0);
		expect(h.lotChecks).toBe(0);
		expect(M.AuditLog.all().map((a) => a.action)).toEqual(expect.arrayContaining(['step_program.run_start', 'step_program.reagent_run_create']));
	});
});

describe('Skip Tip Calibration Error on a reagent run', () => {
	it('is carried to the runner with the assignment, as for wax', async () => {
		seedReagentRun({ status: 'queued', skipTipCalError: true });
		expect((await runnerAssignment(DEVICE, 0))!.skipTipCalError).toBe(true);
		seedReagentRun({ status: 'queued', skipTipCalError: false });
		expect((await runnerAssignment(DEVICE, 0))!.skipTipCalError).toBe(false);
	});
});

describe('runnerCheckCart on a reagent run', () => {
	it('an empty read skips; a cart not at the wax stage skips with the reason; a good cart goes on the reagent run and fills', async () => {
		seedReagentRun();
		expect(await runnerCheckCart(DEVICE, 'r1', 1, '')).toEqual({ decision: 'skip', reason: 'No Barcode Read' });
		seedReagentRun();
		h.problem = "Cartridge C1 can't be reagent-filled — it hasn't finished wax filling.";
		expect(await runnerCheckCart(DEVICE, 'r1', 1, 'C1')).toEqual({ decision: 'skip', reason: h.problem });
		expect(h.attach).toEqual([]);
		h.problem = null;
		expect(await runnerCheckCart(DEVICE, 'r1', 2, 'C2')).toEqual({ decision: 'fill', reason: null });
		expect(h.attach).toEqual([{ barcode: 'C2', reagentRunId: 'rb1' }]);
		expect(M.StepProgramRun.get('r1')!.cartOutcomes[1]).toMatchObject({ barcode: 'C2', decision: 'fill', attached: true });
	});
	it('the same barcode on a later cart is the repeat skip', async () => {
		seedReagentRun();
		h.onRun.add('C1');
		expect(await runnerCheckCart(DEVICE, 'r1', 2, 'C1')).toEqual({ decision: 'skip', reason: 'Cartridge C1 is already on this reagent run.' });
	});
	it('Accept Any Barcode: any barcode fills, nothing is looked up or put on the run, as for wax', async () => {
		seedReagentRun({ scanPresenceOnly: true });
		h.problem = 'would have been refused';
		expect(await runnerCheckCart(DEVICE, 'r1', 1, 'ANYTHING')).toEqual({ decision: 'fill', reason: null });
		expect(h.attach).toEqual([]);
	});
});

describe('Cart Check Pre-fetched on a reagent run', () => {
	it('the snapshot lists the carts at the wax stage; no test mode', async () => {
		M.CartridgeRecord.reset([
			{ _id: 'C2', status: 'wax_ready' },
			{ _id: 'C1', status: 'wax_filled' },
			{ _id: 'B1', status: 'backing' },
			{ _id: 'R1', status: 'reagent_filled' }
		]);
		const s = await buildCartSnapshot({ fluid: 'reagent', scanPresenceOnly: false, testMode: true });
		expect(s).toMatchObject({ recordsCarts: true, testMode: false, eligible: ['C1', 'C2'], complete: true });
		expect(await buildCartSnapshot({ fluid: 'reagent', scanPresenceOnly: true })).toMatchObject({ recordsCarts: false, eligible: [] });
	});
	it('the live re-check: the admission rule, and the cart already on the run fills for its own cart only', async () => {
		const run = { status: 'running', fluid: 'reagent', reagentRunId: 'rb1', cartOutcomes: [{ cart: 1, barcode: 'C1', decision: 'fill' }, { cart: 2 }] };
		h.problem = 'Not At Wax';
		expect(await liveCartVerdict(run, 1, 'C9')).toEqual({ decision: 'skip', reason: 'Not At Wax' });
		h.problem = null;
		expect(await liveCartVerdict(run, 1, 'C9')).toEqual({ decision: 'fill', reason: null });
		h.onRun.add('C1');
		expect(await liveCartVerdict(run, 0, 'C1')).toEqual({ decision: 'fill', reason: null });
		expect(await liveCartVerdict(run, 1, 'C1')).toEqual({ decision: 'skip', reason: 'Cartridge C1 is already on this reagent run.' });
	});
});

describe('runnerEvents on a reagent run', () => {
	it('running moves the record to Running; a fill decision puts the cart on it; tips land on it with the reagent tip cursor; the end finalizes the reagent run with the filled carts', async () => {
		seedReagentRun({ status: 'preflight' });
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'run_state', { state: 'running' }),
			ev(2, 'cart', { cart: 1, barcode: 'C1', decision: 'fill' }),
			ev(3, 'cart', { cart: 1, outcome: 'filled' }),
			ev(4, 'cart', { cart: 2, barcode: 'C2', decision: 'skip', reason: 'x' }),
			ev(5, 'cart', { cart: 2, outcome: 'skipped' }),
			ev(6, 'tips', { used: ['F1', 'G1', 'H1', 'A2'], nextTipIndex: 9 }),
			ev(7, 'run_state', { state: 'completed' })
		] as any);
		const rb = M.ReagentBatchRecord.get('rb1')!;
		expect(rb.status).toBe('Running');
		expect(rb.runStartTime).toBeInstanceOf(Date);
		expect(rb.pipetteTipState.after).toMatchObject({ nextTipIndex: 9 });
		expect(h.cleared).toEqual([['robot-b14', 'reagent']]);
		expect(h.attach).toEqual([{ barcode: 'C1', reagentRunId: 'rb1' }]);
		expect(h.waxFinalize).toEqual([]);
		expect(h.finalize).toEqual([expect.objectContaining({ stepRunId: 'r1', reagentRunId: 'rb1', status: 'completed', recordsCarts: true, leaveCarts: false, filledBarcodes: ['C1'] })]);
		expect(M.StepProgramRun.get('r1')!.finalizedAt).toBeInstanceOf(Date);
	});
	it('a stopped run is finalized with the carts the runner reported filled, as wax is', async () => {
		seedReagentRun();
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'C1', decision: 'fill' }),
			ev(2, 'cart', { cart: 1, outcome: 'filled' }),
			ev(3, 'cart', { cart: 2, barcode: 'C2', decision: 'fill' }),
			ev(4, 'run_state', { state: 'stopped', reason: 'Operator Stop' })
		] as any);
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'stopped', filledBarcodes: ['C1'], reason: 'Operator Stop' })]);
	});
	it('Accept Any Barcode: a fill decision records no cart; the end says so', async () => {
		seedReagentRun({ scanPresenceOnly: true });
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'ANY', decision: 'fill' }), ev(2, 'cart', { cart: 1, outcome: 'filled' }), ev(3, 'run_state', { state: 'completed' })] as any);
		expect(h.attach).toEqual([]);
		expect(h.finalize).toEqual([expect.objectContaining({ recordsCarts: false })]);
	});
	it('a fill reported after the run ended in BIMS is recorded late on the reagent run, once', async () => {
		seedReagentRun({ status: 'stopped', finalizedAt: new Date(), cartOutcomes: [{ cart: 1, barcode: 'C1', decision: 'fill', decidedAt: new Date() }, { cart: 2 }] });
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, outcome: 'filled' })] as any);
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, outcome: 'filled' })] as any);
		expect(h.late).toEqual([{ barcode: 'C1', reagentRunId: 'rb1' }]);
	});
});
