/**
 * The Step Program server (STEP-PROGRAM-1 §8, §9) against an in-memory
 * database: compile stamps, Run Mode rules, startStepRun refusals and what a
 * start creates, operator controls, runner events (dedupe, rows, effects,
 * dry / barcode-present-only), check-cart, the control long-poll and the
 * heartbeat. The compiler and checker are mocked (builders B / A).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => ({
	settings: {
		robotId: 'robot-b14',
		scanPresenceOnly: false,
		testMode: false,
		cartPosition: 1,
		waxSourceLot: null as string | null
	},
	robots: new Map<string, any>(),
	conflict: null as null | { message: string },
	tip: { well: 'F1', index: 5, source: 'run' as 'run' | 'studio' | 'manual' | 'default', at: null },
	lease: { holder: null as null | string, claims: [] as string[], releases: [] as string[] },
	attach: [] as { barcode: string; waxRunId: string }[],
	attachFail: null as null | string,
	problem: null as null | string,
	/** attachCart's bucket refusal by barcode (an open pass that lists the cart is past backing). */
	bucketRefusals: new Map<string, string>(),
	/** The mocked attachCart moves an existing CartridgeRecord to wax_filling, as the real one does. */
	attachMovesCart: false,
	finalize: [] as any[],
	/** recordLateFill calls (runner 0.5.0: a fill reported after BIMS ended the run). */
	late: [] as { barcode: string; waxRunId: string }[]
}));

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('./__tests__/fake-db');
	return {
		connectDB: async () => {},
		generateId: (() => {
			let n = 0;
			return (size?: number) => `id${++n}`.slice(0, size ?? 99);
		})(),
		...fakeModels(['StepProgram', 'StepProgramRun', 'StepProgramRunner', 'RobotSoftwareVersion', 'ArmWaxFillRun', 'ArmWaxFillSettings', 'WaxFillingRun', 'RobotArmMove', 'AuditLog', 'OpentronsRobot', 'CartridgeRecord', 'BimsAnomaly'])
	};
});
vi.mock('$lib/server/arm-wax-fill', () => ({ getSettings: async () => ({ ...h.settings }) }));
vi.mock('$lib/server/opentrons/proxy', () => ({
	getRobot: async (id: string) => h.robots.get(id) ?? null,
	bridgeDeviceIdForRobot: (r: { name?: string; bridgeDeviceId?: string }) => {
		if (r.bridgeDeviceId) return r.bridgeDeviceId;
		const m = (r.name ?? '').match(/\b([A-Z]\d{2})\b/);
		return m ? `ot2-${m[1].toLowerCase()}-bridge` : 'unknown-bridge';
	}
}));
vi.mock('$lib/server/manufacturing/resource-locks', () => ({ findRobotConflict: async () => h.conflict }));
vi.mock('$lib/server/opentrons/tip-cursor', () => ({
	nextStudioTipWell: async () => ({ ...h.tip }),
	profileForTiprack: () => 'wax',
	clearManualTip: vi.fn(async () => {})
}));
vi.mock('$lib/server/robot-arm-motion', () => {
	class ArmMotionBusy extends Error {
		constructor(readonly holder: { label: string; username: string | null }) {
			super(`the arm is busy (${holder.label})`);
		}
	}
	return {
		ArmMotionBusy,
		claimArmMotion: async (c: { owner: string }) => {
			if (h.lease.holder && h.lease.holder !== c.owner) throw new ArmMotionBusy({ label: 'Return Home', username: 'sam' });
			h.lease.holder = c.owner;
			h.lease.claims.push(c.owner);
		},
		releaseArmMotion: async (owner: string) => {
			if (h.lease.holder === owner) h.lease.holder = null;
			h.lease.releases.push(owner);
		}
	};
});
vi.mock('$lib/server/services/robot-link/resolve-robot', () => ({ robotIdForDevice: async () => null }));
vi.mock('./inputs', () => ({ resolveCompileInputs: vi.fn(async () => ({ robot: { id: 'robot-b14', name: 'OT-2 B14', slot: 'b14' } })) }));
vi.mock('$lib/step-program/compile', () => ({ compileArmWaxLine: vi.fn() }));
vi.mock('$lib/step-program/check', () => ({ checkProgram: vi.fn() }));
vi.mock('./cart-effects', () => {
	class AttachError extends Error {}
	return {
		AttachError,
		cartScanProblem: vi.fn(async () => h.problem),
		bucketRefusal: vi.fn(async (barcode: string) => h.bucketRefusals.get(barcode) ?? null),
		bucketRefusedBarcodes: vi.fn(async (codes: string[]) => new Set(codes.filter((c) => h.bucketRefusals.has(c)))),
		attachCart: vi.fn(async (_u: unknown, _run: unknown, waxRunId: string, barcode: string) => {
			if (h.attachFail) throw new AttachError(h.attachFail);
			const refusal = h.bucketRefusals.get(barcode);
			if (refusal) throw new AttachError(refusal);
			h.attach.push({ barcode, waxRunId });
			if (h.attachMovesCart) {
				const { CartridgeRecord } = (await import('$lib/server/db')) as any;
				await CartridgeRecord.updateOne({ _id: barcode }, { $set: { status: 'wax_filling', 'waxFilling.runId': waxRunId } });
			}
		}),
		recordLateFill: vi.fn(async (_u: unknown, _run: unknown, waxRunId: string, barcode: string) => {
			if (h.attachFail) throw new AttachError(h.attachFail);
			h.late.push({ barcode, waxRunId });
			return { advanced: 1 };
		}),
		finalizeWaxRun: vi.fn(async (_u: unknown, f: unknown) => {
			h.finalize.push(f);
			return { waxRun: 'w' };
		})
	};
});

import * as db from '$lib/server/db';
import type { FakeModel } from './__tests__/fake-db';
import { compileArmWaxLine } from '$lib/step-program/compile';
import { checkProgram } from '$lib/step-program/check';
import { tinyProgram } from './__tests__/program-fixture';
import {
	StepProgramError,
	cancelStepRun,
	compileStepProgram,
	controlRefusal,
	controlStepRun,
	editStepValues,
	getStepRun,
	recoverStepRun,
	runModeReadiness,
	runnerAssignment,
	runnerCheckCart,
	runnerControl,
	runnerEvents,
	runnerHeartbeat,
	saveRunMode,
	startStepRun,
	stepRunGuard,
	cleanCompileOptions,
	cleanStepRunOptions,
	getStepRunOptions,
	saveStepRunOptions,
	startStepRunFromSetup,
	getStepModeSettings
} from './service';
import { stampOf } from './common';
import { cartListHash, localControlOf } from './runner';

const M = db as unknown as Record<string, FakeModel>;
const USER = { _id: 'u1', username: 'alejandro' };
const DEVICE = 'ot2-b14-steprunner';
const OK_CHECK = { ok: true, errors: [], warnings: [], checkerVersion: 't', checkedAt: '', summary: { tipsWorstCase: 1, waxNeededUl: 1, plannedSeconds: { ot2: 1, arm: 1 }, steps: { ot2: 1, arm: 1 } } };

function seedProgram(over: Record<string, unknown> = {}) {
	const programJson = JSON.stringify(tinyProgram());
	const doc = {
		_id: 'prog1',
		name: 'Tiny',
		robot: { _id: 'robot-b14', name: 'OT-2 B14', slot: 'b14' },
		fluid: 'wax',
		carts: 2,
		options: { carts: 2, fluid: 'wax', liftMode: 'home', finalHome: true, chainGrab: true, scanSource: 'ot2-scanner', lookahead: 1 },
		programJson,
		stamp: stampOf(programJson),
		check: OK_CHECK,
		version: 1,
		archived: false,
		...over
	};
	M.StepProgram.reset([doc]);
	return doc;
}

function freshRunner(at = new Date()) {
	M.StepProgramRunner.reset([{ _id: DEVICE, robotId: 'robot-b14', lastSeenAt: at, version: 'r1', robot: { apiVersion: '7.0.2', systemVersion: null }, armLink: { up: true } }]);
}

const stepMode = () => M.ArmWaxFillSettings.reset([{ _id: 'default', runModeByRobot: { 'robot-b14': 'step-program' } }]);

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
	h.robots = new Map([['robot-b14', { _id: 'robot-b14', name: 'OT-2 B14' }]]);
	h.settings = { robotId: 'robot-b14', scanPresenceOnly: false, testMode: false, cartPosition: 1, waxSourceLot: null };
	h.conflict = null;
	h.tip = { well: 'F1', index: 5, source: 'run', at: null };
	h.lease = { holder: null, claims: [], releases: [] };
	h.attach = [];
	h.attachFail = null;
	h.problem = null;
	h.bucketRefusals = new Map();
	h.attachMovesCart = false;
	h.finalize = [];
	h.late = [];
	vi.mocked(compileArmWaxLine).mockReset();
	vi.mocked(checkProgram).mockReset();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

// ── compile ────────────────────────────────────────────────────────────────

describe('compileStepProgram', () => {
	it('stores stamp = sha256(programJson) of exactly the stored text, with the check', async () => {
		vi.mocked(compileArmWaxLine).mockReturnValue(tinyProgram());
		vi.mocked(checkProgram).mockReturnValue(OK_CHECK);
		const d = await compileStepProgram(USER, { robotId: 'robot-b14', name: ' Two  Carts ', options: { carts: 2, fluid: 'wax' } as any });
		const row = M.StepProgram.get(d._id)!;
		expect(row.stamp).toBe(crypto.createHash('sha256').update(row.programJson, 'utf8').digest('hex'));
		expect(d.stamp).toBe(row.stamp);
		expect(d.name).toBe('Two Carts');
		expect(d.checkOk).toBe(true);
		expect(d.options).toMatchObject({ carts: 2, fluid: 'wax', liftMode: 'home', lookahead: 3, finalHome: false, touchTipSpeed: 60, touchTipRadius: 1 });
		expect(M.AuditLog.all().map((a) => a.action)).toContain('step_program.compile');
	});
	it('a compiler or checker stub surfaces as 501; bad options as 400', async () => {
		vi.mocked(compileArmWaxLine).mockImplementation(() => {
			throw new Error('compileArmWaxLine: not implemented');
		});
		expect(await refusal(compileStepProgram(USER, { robotId: 'robot-b14', name: 'X', options: { carts: 1, fluid: 'wax' } as any }))).toBe('501 Compiler Not Available');
		vi.mocked(compileArmWaxLine).mockReturnValue(tinyProgram());
		vi.mocked(checkProgram).mockImplementation(() => {
			throw new Error('checkProgram: not implemented');
		});
		expect(await refusal(compileStepProgram(USER, { robotId: 'robot-b14', name: 'X', options: { carts: 1, fluid: 'wax' } as any }))).toBe('501 Checker Not Available');
		expect(await refusal(compileStepProgram(USER, { robotId: 'robot-b14', name: 'X', options: { carts: 30, fluid: 'wax' } as any }))).toBe('400 Carts Must Be 1 To 24');
		expect(await refusal(compileStepProgram(USER, { robotId: 'robot-b14', name: 'X', options: { carts: 1, fluid: 'wax', lookahead: 9 } as any }))).toBe('400 Lookahead Must Be 1 To 8');
	});
	it('a value edit re-checks, re-stamps and bumps the version', async () => {
		seedProgram();
		vi.mocked(checkProgram).mockReturnValue({ ...OK_CHECK, ok: false, errors: [{ rule: 'bounds', stepId: 'ot2.c1.move', message: 'Out' }] });
		const d = await editStepValues(USER, 'prog1', [{ track: 'ot2', stepId: 'ot2.c1.move', path: 'to.z', value: 999 }]);
		const row = M.StepProgram.get('prog1')!;
		expect(row.version).toBe(2);
		expect(row.stamp).toBe(stampOf(row.programJson));
		expect(JSON.parse(row.programJson).tracks.ot2[3].to.z).toBe(999);
		expect(d.checkOk).toBe(false);
		expect(d.errorCount).toBe(1);
	});
});

// ── Run tab start (2026-12-07) ─────────────────────────────────────────────

describe('Step run options and the Run card start', () => {
	it('defaults to Pre-fetched, validates, saves only a change and audits it', async () => {
		expect(await getStepRunOptions()).toEqual({ cartCheck: 'prefetched', cartCheckMaxAgeS: 1800, touchTipSpeed: 60, touchTipRadius: 1, liftMode: 'safeHeight', safeTravelZ: 140, rowsPerTrip: 2 });
		expect(() => cleanStepRunOptions({ cartCheck: 'maybe' })).toThrow('Cart Check Must Be Live Or Pre-fetched');
		expect(() => cleanStepRunOptions({ cartCheck: 'prefetched', cartCheckMaxAgeS: '5' })).toThrow('Snapshot Max Age');
		expect(() => cleanStepRunOptions({ touchTipSpeed: '81' })).toThrow('Touch Tip Speed Must Be 1 To 80 mm/s');
		expect(() => cleanStepRunOptions({ touchTipRadius: '2' })).toThrow('Touch Tip Radius Must Be 0.1 To 1');
		expect(() => cleanStepRunOptions({ liftMode: 'up' })).toThrow('Lift Mode Must Be Home Or Safe Height');
		expect(cleanStepRunOptions({ liftMode: 'home', rowsPerTrip: 1 })).toMatchObject({ liftMode: 'home', rowsPerTrip: 1 });
		expect(() => cleanStepRunOptions({ rowsPerTrip: 3 })).toThrow('Rows Per Trip Must Be 1 Or 2');
		expect(() => cleanStepRunOptions({ liftMode: 'safeHeight', safeTravelZ: '120' })).toThrow('Safe Travel Z Must Be 130 To 149 mm');
		expect(() => cleanStepRunOptions({ liftMode: 'safeHeight', safeTravelZ: '150' })).toThrow('Safe Travel Z Must Be 130 To 149 mm');
		await saveStepRunOptions(USER, { cartCheck: 'prefetched', cartCheckMaxAgeS: '1800' });
		expect(M.AuditLog.all().filter((a) => a.action === 'step_program.run_options')).toHaveLength(0);
		await saveStepRunOptions(USER, { cartCheck: 'live', cartCheckMaxAgeS: '600' });
		expect(await getStepRunOptions()).toEqual({ cartCheck: 'live', cartCheckMaxAgeS: 600, touchTipSpeed: 60, touchTipRadius: 1, liftMode: 'safeHeight', safeTravelZ: 140, rowsPerTrip: 2 });
		expect(M.AuditLog.all().filter((a) => a.action === 'step_program.run_options')).toHaveLength(1);
		await saveStepRunOptions(USER, { cartCheck: 'live', cartCheckMaxAgeS: '600', touchTipSpeed: '40', touchTipRadius: '0.8' });
		expect(await getStepRunOptions()).toEqual({ cartCheck: 'live', cartCheckMaxAgeS: 600, touchTipSpeed: 40, touchTipRadius: 0.8, liftMode: 'safeHeight', safeTravelZ: 140, rowsPerTrip: 2 });
		// A form without the Touch Tip fields keeps the saved values.
		await saveStepRunOptions(USER, { cartCheck: 'live', cartCheckMaxAgeS: '600' });
		expect(await getStepRunOptions()).toMatchObject({ touchTipSpeed: 40, touchTipRadius: 0.8 });
		expect(M.AuditLog.all().filter((a) => a.action === 'step_program.run_options')).toHaveLength(2);
		await saveStepRunOptions(USER, { cartCheck: 'live', cartCheckMaxAgeS: '600', liftMode: 'safeHeight', safeTravelZ: '145' });
		expect(await getStepRunOptions()).toMatchObject({ liftMode: 'safeHeight', safeTravelZ: 145, touchTipSpeed: 40 });
		// A form without the Lift fields keeps them too.
		await saveStepRunOptions(USER, { cartCheck: 'live', cartCheckMaxAgeS: '600' });
		expect(await getStepRunOptions()).toMatchObject({ liftMode: 'safeHeight', safeTravelZ: 145 });
	});
	it('refuses outside Step Program mode and for more than 24 carts, compiling nothing', async () => {
		const start = (carts: number) => startStepRunFromSetup(USER, { robotId: 'robot-b14', carts, tiprackRefilled: false });
		expect(await refusal(start(2))).toBe('409 Run Mode Is Not Step Program');
		stepMode();
		expect(await refusal(start(25))).toBe('400 Runs Must Be 1 To 24');
		expect(M.StepProgram.all()).toHaveLength(0);
	});
	it('compiles from the saved options with the Protocol defaults, archives a program whose check fails', async () => {
		stepMode();
		vi.mocked(compileArmWaxLine).mockReturnValue(tinyProgram());
		vi.mocked(checkProgram).mockReturnValue({ ...OK_CHECK, ok: false, errors: [{ rule: 'bounds', stepId: null, message: 'Cart Too Low' }] });
		expect(await refusal(startStepRunFromSetup(USER, { robotId: 'robot-b14', carts: 3, tiprackRefilled: false }))).toBe('409 Check Failed: Cart Too Low');
		const row = M.StepProgram.all()[0];
		expect(row.archived).toBe(true);
		expect(row.options).toMatchObject({ carts: 3, fluid: 'wax', liftMode: 'safeHeight', safeTravelZ: 140, rowsPerTrip: 2, finalHome: false, chainGrab: true, scanSource: 'ot2-scanner', lookahead: 3, cartCheck: 'prefetched', cartCheckMaxAgeS: 1800, touchTipSpeed: 60, touchTipRadius: 1 });
		expect(M.StepProgramRun.all()).toHaveLength(0);
	});
	it('builds the program again when the Next Tip moved under the start, up to 3 times', async () => {
		stepMode();
		freshRunner();
		vi.mocked(compileArmWaxLine).mockReturnValue(tinyProgram());
		vi.mocked(checkProgram).mockReturnValue(OK_CHECK);
		// The compiled program starts at index 5; the cursor says 7 on every read: three builds, then the answer.
		h.tip = { well: 'H1', index: 7, source: 'run', at: null };
		expect(await refusal(startStepRunFromSetup(USER, { robotId: 'robot-b14', carts: 1, tiprackRefilled: false }))).toBe('409 Next Tip Changed While Starting');
		expect(M.StepProgram.all()).toHaveLength(3);
		expect(M.StepProgram.all().every((p) => p.archived === true)).toBe(true);
		expect(M.StepProgramRun.all()).toHaveLength(0);
		h.tip = { well: 'F1', index: 5, source: 'run', at: null };
	});
	it('starts the compiled program', async () => {
		stepMode();
		freshRunner();
		vi.mocked(compileArmWaxLine).mockReturnValue(tinyProgram());
		vi.mocked(checkProgram).mockReturnValue(OK_CHECK);
		const run = await startStepRunFromSetup(USER, { robotId: 'robot-b14', carts: 2, tiprackRefilled: true });
		expect(run).toMatchObject({ status: 'queued', fluid: 'wax', programName: '2 Carts' });
		expect(M.StepProgramRun.all()[0].tiprackRefilled).toBe(true);
	});
	it('compiles Safe Height with its travel Z when Lift Mode is saved as Safe Height', async () => {
		stepMode();
		freshRunner();
		await saveStepRunOptions(USER, { cartCheck: 'prefetched', cartCheckMaxAgeS: '1800', liftMode: 'safeHeight', safeTravelZ: '142' });
		vi.mocked(compileArmWaxLine).mockReturnValue(tinyProgram());
		vi.mocked(checkProgram).mockReturnValue(OK_CHECK);
		await startStepRunFromSetup(USER, { robotId: 'robot-b14', carts: 1, tiprackRefilled: false });
		expect(M.StepProgram.all()[0].options).toMatchObject({ liftMode: 'safeHeight', safeTravelZ: 142 });
	});
});

// ── run mode ───────────────────────────────────────────────────────────────

describe('Run Mode', () => {
	it('reports every readiness reason in Title Case', async () => {
		const r = await runModeReadiness('robot-b14');
		expect(r).toMatchObject({ mode: 'protocol', ready: false, reasons: ['Runner Not Installed'], runner: null, activeRunId: null });
		freshRunner(new Date(Date.now() - 120_000));
		M.ArmWaxFillRun.reset([{ _id: 'loop', status: 'running' }]);
		expect((await runModeReadiness('robot-b14')).reasons).toEqual(['Runner Offline', 'Robot Busy']);
	});
	it('refuses Step Program until ready, then saves it and audits', async () => {
		expect(await refusal(saveRunMode(USER, 'robot-b14', 'step-program'))).toBe('409 Runner Not Installed');
		freshRunner(new Date(Date.now() - 120_000));
		M.ArmWaxFillRun.reset([{ _id: 'loop', status: 'running' }]);
		expect(await refusal(saveRunMode(USER, 'robot-b14', 'step-program'))).toBe('409 Runner Offline, Robot Busy');
		M.ArmWaxFillRun.reset([]);
		freshRunner();
		expect(await saveRunMode(USER, 'robot-b14', 'step-program')).toEqual({ mode: 'step-program' });
		expect(await getStepModeSettings('robot-b14')).toMatchObject({ mode: 'step-program', options: { cartCheck: 'prefetched' } });
		expect(M.ArmWaxFillSettings.get('default')!.runModeByRobot['robot-b14']).toBe('step-program');
		expect(M.AuditLog.all().find((a) => a.action === 'step_program.run_mode')?.newData).toMatchObject({ robotId: 'robot-b14', from: 'protocol', to: 'step-program' });
	});
	it('refuses switching back to Protocol while a step run is active', async () => {
		stepMode();
		M.StepProgramRun.reset([{ _id: 'r1', robot: { _id: 'robot-b14' }, status: 'running', startedAt: new Date(), deviceId: DEVICE }]);
		expect(await refusal(saveRunMode(USER, 'robot-b14', 'protocol'))).toBe('409 Step Program Run Active');
		M.StepProgramRun.reset([]);
		expect((await saveRunMode(USER, 'robot-b14', 'protocol')).mode).toBe('protocol');
	});
	it('shows the robot software warning', async () => {
		M.RobotSoftwareVersion.reset([{ _id: 'robot-b14', first: { api: '7.0.2', system: null }, current: { api: '7.1.0', system: null }, changes: [] }]);
		expect((await runModeReadiness('robot-b14')).versionWarning).toBe('Robot Software Changed: 7.0.2 → 7.1.0');
	});
});

// ── start ──────────────────────────────────────────────────────────────────

describe('startStepRun', () => {
	const start = () => startStepRun(USER, { programId: 'prog1', tiprackRefilled: false });

	it('refuses: check not ok, stamp mismatch, archived, run mode, active run, loop running, robot busy, runner offline, arm busy', async () => {
		seedProgram({ check: { ...OK_CHECK, ok: false } });
		expect(await refusal(start())).toBe('409 Program Check Not Ok');
		seedProgram({ stamp: 'deadbeef' });
		expect(await refusal(start())).toBe('409 Program Stamp Mismatch');
		seedProgram({ archived: true });
		expect(await refusal(start())).toBe('409 Program Archived');
		seedProgram();
		expect(await refusal(start())).toBe('409 Run Mode Is Not Step Program');
		stepMode();
		M.StepProgramRun.reset([{ _id: 'other', robot: { _id: 'robot-b14' }, status: 'paused', startedAt: new Date(), deviceId: DEVICE }]);
		expect(await refusal(start())).toBe('409 Step Program Run Active');
		M.StepProgramRun.reset([]);
		M.ArmWaxFillRun.reset([{ _id: 'loop', status: 'running' }]);
		expect(await refusal(start())).toBe('409 Protocol Loop Running');
		M.ArmWaxFillRun.reset([]);
		h.conflict = { message: 'Robot already has an active wax run (Running).' };
		expect(await refusal(start())).toBe('409 Robot Busy: Robot already has an active wax run (Running).');
		h.conflict = null;
		expect(await refusal(start())).toBe('409 Runner Offline');
		freshRunner();
		// 2026-12-09: the tip BIMS shows is the tip the run takes: a cursor that moved since the build refuses
		// (startStepRunFromSetup builds again and retries on this answer).
		h.tip = { well: 'H2', index: 15, source: 'studio', at: null };
		expect(await refusal(start())).toBe('409 Next Tip Changed While Starting');
		h.tip = { well: 'E1', index: 4, source: 'manual', at: null };
		expect(await refusal(start())).toBe('409 Next Tip Changed While Starting');
		h.tip = { well: 'F1', index: 5, source: 'run', at: null };
		h.lease.holder = 'return:x';
		expect(await refusal(start())).toBe('409 Arm Busy: Return Home');
		expect(M.StepProgramRun.all()).toHaveLength(0);
		expect(M.WaxFillingRun.all()).toHaveLength(0);
	});

	it('creates the WaxFillingRun (experimental), the queued run and holds the arm lease', async () => {
		seedProgram();
		stepMode();
		freshRunner();
		const v = await start();
		expect(v).toMatchObject({ status: 'queued', fluid: 'wax', carts: 2, programName: 'Tiny', control: null });
		expect(v.cartOutcomes).toEqual([
			{ cart: 1, barcode: null, decision: null, outcome: null },
			{ cart: 2, barcode: null, decision: null, outcome: null }
		]);
		const run = M.StepProgramRun.get(v._id)!;
		expect(run).toMatchObject({ deviceId: DEVICE, stamp: seedProgram().stamp, waxRunId: v.waxRunId });
		const wax = M.WaxFillingRun.get(v.waxRunId!)!;
		expect(wax).toMatchObject({ status: 'Loading', robot: { _id: 'robot-b14' }, armWaxFill: { stepProgramRunId: v._id, experimental: true, oneRunPerLoop: true } });
		expect(wax.pipetteTipState.before.nextTipIndex).toBe(5);
		expect(h.lease.holder).toBe(`step-program:${v._id}`);
		const strictOff = M.WaxFillingRun.calls.find((c) => c.op === 'updateOne' && (c.args[2] as any)?.strict === false);
		expect(strictOff).toBeTruthy();
		expect(M.AuditLog.all().map((a) => a.action)).toEqual(expect.arrayContaining(['step_program.run_start', 'step_program.wax_run_create']));
	});

	it('refuses a dry program: real wax runs only', async () => {
		seedProgram({ fluid: 'dry' });
		stepMode();
		freshRunner();
		expect(await refusal(start())).toBe('409 Only Real Wax Runs');
		expect(M.StepProgramRun.all()).toHaveLength(0);
	});
	it('compile refuses a dry fluid', async () => {
		expect(() => cleanCompileOptions({ carts: 2, fluid: 'dry' })).toThrow('Only Real Wax Runs');
		expect(cleanCompileOptions({ carts: 2 })).toMatchObject({ fluid: 'wax' });
	});
});

// ── controls ───────────────────────────────────────────────────────────────

describe('controls', () => {
	it('controlRefusal rules', () => {
		expect(controlRefusal('running', 'pause', [])).toBeNull();
		expect(controlRefusal('running', 'resume', [])).toBe('Run Not Paused');
		expect(controlRefusal('paused', 'resume', [])).toBeNull();
		// Try Again At (2026-12-08)
		expect(controlRefusal('paused', 'retryTip:C4', [])).toBeNull();
		expect(controlRefusal('running', 'retryTip:C4', [])).toBeNull();
		expect(controlRefusal('queued', 'retryTip:C4', [])).toBe('Run Not Started');
		expect(controlRefusal('stopping', 'retryTip:C4', [])).toBe('Run Not Running');
		expect(controlRefusal('paused', 'retryTip:C4', [{ action: 'retryTip:B2', ackedAt: null }])).toBe('Grab Tip Already Sent');
		expect(controlRefusal('paused', 'retryTip:C4', [{ action: 'stop', ackedAt: null }])).toBe('Stop Already Sent');
		expect(controlRefusal('queued', 'pause', [])).toBe('Run Not Started');
		expect(controlRefusal('running', 'pause', [{ action: 'pause', ackedAt: null }])).toBe('Pause Already Sent');
		expect(controlRefusal('running', 'pause', [{ action: 'stop', ackedAt: null }])).toBe('Stop Already Sent');
		expect(controlRefusal('completed', 'stop', [])).toBe('Run Already Ended');
		expect(controlRefusal('paused', 'stop', [])).toBeNull();
	});

	// The floor helper (services/floor-helper) ports controlRefusal; both run these same cases.
	it('controlRefusal matches the floor helper cases', () => {
		const file = new URL('../../../../services/floor-helper/test/refusal-cases.json', import.meta.url);
		const cases = JSON.parse(readFileSync(file, 'utf8')) as { status: string; action: string; controls: { action: string; ackedAt: string | null }[]; expect: string | null }[];
		expect(cases.length).toBeGreaterThan(10);
		for (const c of cases) expect(controlRefusal(c.status, c.action as never, c.controls), `${c.status} ${c.action}`).toBe(c.expect);
	});

	it('numbers controls 1, 2, 3; the runner long-poll gets the newest after its seq; a run_state acks', async () => {
		freshRunner();
		M.StepProgramRun.reset([{ _id: 'r1', robot: { _id: 'robot-b14' }, deviceId: DEVICE, status: 'running', control: [], controlSeq: 0, carts: 1, cartOutcomes: [{ cart: 1 }], startedAt: new Date(), programJson: '{}' }]);
		const v1 = await controlStepRun(USER, 'r1', 'pause');
		expect(v1.control).toEqual({ seq: 1, action: 'pause', acked: false });
		expect(await runnerControl(DEVICE, 'r1', 0, 0)).toEqual({ seq: 1, action: 'pause' });
		expect(await runnerControl(DEVICE, 'r1', 1, 0)).toBeNull();
		await runnerEvents(DEVICE, 'r1', [{ seq: 1, at: new Date().toISOString(), track: 'runner', stepId: null, kind: 'run_state', ok: true, detail: { state: 'paused' } }]);
		expect((await getStepRun('r1'))!.control).toEqual({ seq: 1, action: 'pause', acked: true });
		const v2 = await controlStepRun(USER, 'r1', 'resume');
		expect(v2.control?.seq).toBe(2);
		const v3 = await controlStepRun(USER, 'r1', 'stop');
		expect(v3.control).toMatchObject({ seq: 3, action: 'stop' });
		expect(await refusal(controlStepRun(USER, 'r1', 'pause'))).toBe('409 Stop Already Sent');
		expect(await runnerControl(DEVICE, 'r1', 1, 0)).toEqual({ seq: 3, action: 'stop' });
		expect(await refusal(runnerControl('ot2-r04-steprunner', 'r1', 0, 0))).toBe('403 Run Belongs To Another Device');
	});

	it('stop of a queued run ends it in BIMS and applies the end effects', async () => {
		M.StepProgramRun.reset([{ _id: 'r1', robot: { _id: 'robot-b14' }, deviceId: DEVICE, status: 'queued', control: [], controlSeq: 0, carts: 1, fluid: 'wax', cartOutcomes: [{ cart: 1 }], waxRunId: 'w1', startedAt: new Date() }]);
		const v = await controlStepRun(USER, 'r1', 'stop');
		expect(v.status).toBe('stopped');
		expect(h.finalize).toHaveLength(1);
		expect(h.finalize[0]).toMatchObject({ status: 'stopped', waxRunId: 'w1', filledBarcodes: [] });
		expect(h.lease.releases).toContain('step-program:r1');
		// The runner may already hold the assignment: it is told to stop.
		expect(await runnerControl(DEVICE, 'r1', 0, 0)).toEqual({ seq: 1, action: 'stop' });
	});

	it('stop of a run whose runner is silent ends it in BIMS and still queues the stop for the runner', async () => {
		const old = new Date(Date.now() - 10 * 60_000);
		M.StepProgramRunner.reset([{ _id: DEVICE, lastSeenAt: old }]);
		M.StepProgramRun.reset([{ _id: 'r1', robot: { _id: 'robot-b14' }, deviceId: DEVICE, status: 'running', control: [], controlSeq: 0, carts: 1, fluid: 'wax', cartOutcomes: [{ cart: 1 }], waxRunId: 'w1', startedAt: old, lastEventAt: old }]);
		const v = await controlStepRun(USER, 'r1', 'stop');
		expect(v).toMatchObject({ status: 'stopped', error: 'Stopped In BIMS: Runner Silent', control: { seq: 1, action: 'stop', acked: false } });
		const r = await runnerEvents(DEVICE, 'r1', [ev(1, 'note', { text: 'back' })] as any);
		expect(r.control).toEqual({ seq: 1, action: 'stop' });
	});

	it('a second Stop ends the run in BIMS when the runner died after the first one', async () => {
		const old = new Date(Date.now() - 10 * 60_000);
		M.StepProgramRunner.reset([{ _id: DEVICE, lastSeenAt: old }]);
		M.StepProgramRun.reset([{ _id: 'r1', robot: { _id: 'robot-b14' }, deviceId: DEVICE, status: 'stopping', control: [{ seq: 1, action: 'stop', at: old, ackedAt: old }], controlSeq: 1, carts: 1, fluid: 'wax', cartOutcomes: [{ cart: 1 }], waxRunId: 'w1', startedAt: old, lastEventAt: old }]);
		const v = await controlStepRun(USER, 'r1', 'stop');
		expect(v).toMatchObject({ status: 'stopped', error: 'Stopped In BIMS: Runner Silent' });
		expect(h.finalize).toHaveLength(1);
	});

	it('a second Stop is still refused while the runner is alive', async () => {
		freshRunner();
		M.StepProgramRun.reset([{ _id: 'r1', robot: { _id: 'robot-b14' }, deviceId: DEVICE, status: 'stopping', control: [{ seq: 1, action: 'stop', at: new Date(), ackedAt: new Date() }], controlSeq: 1, carts: 1, cartOutcomes: [{ cart: 1 }], startedAt: new Date(), lastEventAt: new Date() }]);
		expect(await refusal(controlStepRun(USER, 'r1', 'stop'))).toBe('409 Stop Already Sent');
	});
});

describe('stepRunGuard (the Protocol mode guards)', () => {
	it('matches an active run by robot or by its wax run, and writes nothing', async () => {
		seedRun({ status: 'queued', startedAt: new Date(Date.now() - 60 * 60_000) });   // stale: a reaper would fail it
		expect(await stepRunGuard({ robotId: 'robot-b14' })).toBe(true);
		expect(await stepRunGuard({ robotId: 'robot-r04', waxRunId: 'w1' })).toBe(true);
		expect(await stepRunGuard({ robotId: 'robot-r04', waxRunId: 'w-other' })).toBe(false);
		expect(await stepRunGuard({})).toBe(false);
		expect(M.StepProgramRun.get('r1')!.status).toBe('queued');
		expect(h.finalize).toEqual([]);
	});
});

// ── runner side ────────────────────────────────────────────────────────────

function seedRun(over: Record<string, unknown> = {}) {
	M.StepProgramRun.reset([
		{
			_id: 'r1',
			robot: { _id: 'robot-b14', name: 'OT-2 B14' },
			deviceId: DEVICE,
			status: 'queued',
			fluid: 'wax',
			carts: 2,
			scanPresenceOnly: false,
			testMode: false,
			control: [],
			controlSeq: 0,
			cartOutcomes: [{ cart: 1 }, { cart: 2 }],
			current: { ot2: null, arm: null },
			eventCount: 0,
			lastEventSeq: 0,
			waxRunId: 'w1',
			programJson: JSON.stringify(tinyProgram()),
			stamp: 'abc',
			tiprackRefilled: true,
			startedAt: new Date(),
			...over
		}
	]);
	M.WaxFillingRun.reset([{ _id: 'w1', status: 'Loading', cartridgeIds: [] }]);
}

const ev = (seq: number, kind: string, detail: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
	seq,
	at: new Date(Date.UTC(2026, 11, 4, 12, 0, seq)).toISOString(),
	track: 'runner',
	stepId: null,
	kind,
	ok: true,
	detail,
	...extra
});

describe('runnerAssignment', () => {
	it('hands a queued run to its own device only, once marked assigned', async () => {
		seedRun();
		expect(await runnerAssignment('ot2-r04-steprunner', 0)).toBeNull();
		const a = await runnerAssignment(DEVICE, 0);
		expect(a).toEqual({ runId: 'r1', programJson: M.StepProgramRun.get('r1')!.programJson, stamp: 'abc', tiprackRefilled: true, skipTipCalError: false, controlSeq: 0 });
		expect(M.StepProgramRun.get('r1')!.assignedAt).toBeInstanceOf(Date);
		expect(await refusal(runnerAssignment('bogus', 0))).toBe('400 Unknown Device');
	});
	it('carries the Skip Tip Calibration Error setting to the runner', async () => {
		seedRun({ skipTipCalError: true });
		expect((await runnerAssignment(DEVICE, 0))!.skipTipCalError).toBe(true);
	});
	it('a queued run nobody took for 5 minutes is failed and not handed out', async () => {
		seedRun({ startedAt: new Date(Date.now() - 6 * 60_000) });
		expect(await runnerAssignment(DEVICE, 0)).toBeNull();
		expect(M.StepProgramRun.get('r1')!).toMatchObject({ status: 'failed', error: 'Runner Did Not Take The Run' });
	});
});

describe('runnerEvents', () => {
	it('stores each event once as a Movement Log row (sp-<runId>-<seq>); a re-sent batch applies nothing', async () => {
		seedRun();
		const batch = [
			ev(1, 'run_state', { state: 'preflight' }),
			ev(2, 'run_state', { state: 'running' }),
			ev(3, 'step_start', {}, { track: 'ot2', stepId: 'ot2.c1.move' }),
			ev(4, 'robot_command', { command: { commandType: 'home', params: {}, status: 'succeeded' } }, { track: 'ot2', stepId: 'ot2.home' }),
			ev(5, 'arm_call', { method: 'GET', path: '/servos', status: 200, ms: 12 }, { track: 'arm', stepId: 'arm.grab' })
		];
		const r1 = await runnerEvents(DEVICE, 'r1', batch as any);
		expect(r1).toEqual({ accepted: 5, control: null });
		const rows = M.RobotArmMove.all();
		expect(rows.map((r) => r._id).sort()).toEqual(['sp-r1-1', 'sp-r1-2', 'sp-r1-3', 'sp-r1-4', 'sp-r1-5']);
		expect(rows.find((r) => r._id === 'sp-r1-4')).toMatchObject({ device: 'ot2', kind: 'home', from: 'Step Runner', runId: 'r1' });
		expect(rows.find((r) => r._id === 'sp-r1-5')).toMatchObject({ device: 'arm' });
		expect(rows.find((r) => r._id === 'sp-r1-3')).toMatchObject({ device: 'link', kind: 'step_runner_step_start' });
		const run = M.StepProgramRun.get('r1')!;
		expect(run).toMatchObject({ status: 'running', eventCount: 5, lastEventSeq: 5, links: { bims: true } });
		expect(run.current.ot2).toMatchObject({ stepId: 'ot2.c1.move', label: 'Move To Scan' });
		expect(M.WaxFillingRun.get('w1')!.status).toBe('Running');
		// The same batch again (a retry after a lost answer): nothing new.
		const r2 = await runnerEvents(DEVICE, 'r1', batch as any);
		expect(r2.accepted).toBe(0);
		expect(M.RobotArmMove.all()).toHaveLength(5);
		expect(M.StepProgramRun.get('r1')!.eventCount).toBe(5);
	});

	it('a fill decision puts the cart on the wax run (wax); outcome filled is recorded; completed finalizes with the filled carts', async () => {
		seedRun({ status: 'running' });
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }),
			ev(2, 'cart', { cart: 1, outcome: 'filled' }),
			ev(3, 'cart', { cart: 2, barcode: 'CART-B', decision: 'skip', reason: 'Not Backed' }),
			ev(4, 'cart', { cart: 2, outcome: 'skipped' }),
			ev(5, 'tips', { used: ['F1'], nextTipIndex: 6 }),
			ev(6, 'run_state', { state: 'completed' })
		] as any);
		expect(h.attach).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0]).toMatchObject({ barcode: 'CART-A', decision: 'fill', attached: true, outcome: 'filled' });
		expect(run.cartOutcomes[1]).toMatchObject({ barcode: 'CART-B', decision: 'skip', outcome: 'skipped', reason: 'Not Backed' });
		expect(run.status).toBe('completed');
		expect(run.finalizedAt).toBeInstanceOf(Date);
		expect(M.WaxFillingRun.get('w1')!.pipetteTipState.after).toMatchObject({ nextTipIndex: 6 });
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'completed', recordsCarts: true, filledBarcodes: ['CART-A'], waxRunId: 'w1' })]);
		// A late event never moves a finished run.
		await runnerEvents(DEVICE, 'r1', [ev(7, 'run_state', { state: 'running' })] as any);
		expect(M.StepProgramRun.get('r1')!.status).toBe('completed');
		expect(h.finalize).toHaveLength(1);
	});

	it('effects that failed part way are applied on the retry of the same batch', async () => {
		seedRun({ status: 'running' });
		const batch = [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), ev(2, 'cart', { cart: 1, outcome: 'filled' }), ev(3, 'run_state', { state: 'completed' })];
		const real = M.StepProgramRun.updateOne.bind(M.StepProgramRun);
		let broke = false;
		const spy = vi.spyOn(M.StepProgramRun, 'updateOne').mockImplementation(((f: any, u: any, o: any) => {
			if (!broke && u?.$set?.status === 'completed') {
				broke = true;
				return Promise.reject(new Error('db hiccup'));
			}
			return real(f, u, o);
		}) as any);
		try {
			await expect(runnerEvents(DEVICE, 'r1', batch as any)).rejects.toThrow('db hiccup');
		} finally {
			spy.mockRestore();
		}
		expect(M.StepProgramRun.get('r1')!.status).toBe('running');
		expect(M.RobotArmMove.all()).toHaveLength(3);
		// The runner retries the batch: rows already stored, the missing effect still lands, the rest is not redone.
		const r = await runnerEvents(DEVICE, 'r1', batch as any);
		expect(r.accepted).toBe(0);
		expect(M.StepProgramRun.get('r1')!).toMatchObject({ status: 'completed', appliedThroughSeq: 3 });
		expect(h.attach).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'completed', filledBarcodes: ['CART-A'] })]);
	});

	it('a fill decision uploaded after the run ended never puts a cart on the closed wax run', async () => {
		seedRun({ status: 'stopped', error: 'Stopped In BIMS: Runner Silent', finalizedAt: new Date() });
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' })] as any);
		expect(h.attach).toEqual([]);
		expect(M.StepProgramRun.get('r1')!.cartOutcomes[0]).toMatchObject({ barcode: 'CART-A', decision: 'fill' });
		expect(M.StepProgramRun.get('r1')!.cartOutcomes[0].attached).toBeFalsy();
	});

	it('dry fluid and barcode-present-only record no cart', async () => {
		for (const over of [{ fluid: 'dry' }, { scanPresenceOnly: true }]) {
			h.attach = [];
			h.finalize = [];
			M.RobotArmMove.reset();
			seedRun({ status: 'running', ...over });
			await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), ev(2, 'cart', { cart: 1, outcome: 'filled' }), ev(3, 'run_state', { state: 'completed' })] as any);
			expect(h.attach).toEqual([]);
			expect(h.finalize[0]).toMatchObject({ recordsCarts: false });
		}
	});

	it('failed: the reason is kept, the lease released, the control answer is the newest control', async () => {
		seedRun({ status: 'running', control: [{ seq: 1, action: 'pause', at: new Date(), ackedAt: null }], controlSeq: 1 });
		const r = await runnerEvents(DEVICE, 'r1', [ev(1, 'run_state', { state: 'failed', reason: 'Arm Did Not Arrive' }, { ok: false })] as any);
		expect(r.control).toEqual({ seq: 1, action: 'pause' });
		expect(M.StepProgramRun.get('r1')!).toMatchObject({ status: 'failed', error: 'Arm Did Not Arrive' });
		expect(h.lease.releases).toContain('step-program:r1');
	});

	it('refuses another device and a malformed batch', async () => {
		seedRun();
		expect(await refusal(runnerEvents('ot2-r04-steprunner', 'r1', []))).toBe('403 Run Belongs To Another Device');
		expect(await refusal(runnerEvents(DEVICE, 'r1', {} as any))).toBe('400 events must be an array');
		expect(await refusal(runnerEvents(DEVICE, 'nope', []))).toBe('404 Run Not Found');
	});
});

describe('runnerCheckCart', () => {
	it('an empty read skips; a cart problem skips; a good cart is put on the wax run and fills', async () => {
		seedRun({ status: 'running' });
		expect(await runnerCheckCart(DEVICE, 'r1', 1, '  ')).toEqual({ decision: 'skip', reason: 'No Barcode Read' });
		seedRun({ status: 'running' });
		h.problem = 'Cartridge X is at "wax_filled"';
		expect(await runnerCheckCart(DEVICE, 'r1', 1, 'X')).toEqual({ decision: 'skip', reason: 'Cartridge X is at "wax_filled"' });
		expect(h.attach).toEqual([]);
		seedRun({ status: 'running' });
		h.problem = null;
		expect(await runnerCheckCart(DEVICE, 'r1', 2, 'CART-B')).toEqual({ decision: 'fill', reason: null });
		expect(h.attach).toEqual([{ barcode: 'CART-B', waxRunId: 'w1' }]);
		expect(M.StepProgramRun.get('r1')!.cartOutcomes[1]).toMatchObject({ barcode: 'CART-B', decision: 'fill', attached: true });
	});
	it('the first answer stands on a retry; a bucket refusal at attach skips', async () => {
		seedRun({ status: 'running' });
		h.attachFail = 'Bucket B1 #2: pass closed';
		expect(await runnerCheckCart(DEVICE, 'r1', 1, 'CART-A')).toEqual({ decision: 'skip', reason: 'Bucket B1 #2: pass closed' });
		h.attachFail = null;
		expect(await runnerCheckCart(DEVICE, 'r1', 1, 'CART-A')).toEqual({ decision: 'skip', reason: 'Bucket B1 #2: pass closed' });
		expect(await runnerCheckCart(DEVICE, 'r1', 1, 'OTHER')).toEqual({ decision: 'skip', reason: 'Barcode Changed Since The First Check' });
	});
	it('dry and barcode-present-only fill any barcode without a lookup', async () => {
		for (const over of [{ fluid: 'dry' }, { scanPresenceOnly: true }]) {
			seedRun({ status: 'running', ...over });
			h.problem = 'would refuse';
			expect(await runnerCheckCart(DEVICE, 'r1', 1, 'ANY')).toEqual({ decision: 'fill', reason: null });
			expect(await runnerCheckCart(DEVICE, 'r1', 2, '')).toEqual({ decision: 'skip', reason: 'No Barcode Read' });
		}
		expect(h.attach).toEqual([]);
	});
	it('refuses a run that is not active and a cart out of range', async () => {
		seedRun({ status: 'completed' });
		expect(await refusal(runnerCheckCart(DEVICE, 'r1', 1, 'A'))).toBe('409 Run Not Active');
		seedRun({ status: 'running' });
		expect(await refusal(runnerCheckCart(DEVICE, 'r1', 3, 'A'))).toBe('400 Cart Out Of Range');
	});
});

describe('runnerHeartbeat', () => {
	it('writes the one runner row, renews the run lease and the arm link', async () => {
		seedRun({ status: 'running' });
		const r = await runnerHeartbeat(DEVICE, {
			deviceId: DEVICE,
			version: 'step-runner 0.1',
			robot: { api_version: '7.0.2', system_version: '1.4.6', robot_serial: 'S1', name: 'B14' },
			armLink: { up: false, rttMs: 3, clockOffsetMs: -12 },
			state: 'running',
			runId: 'r1'
		});
		expect(r.ok).toBe(true);
		expect(M.StepProgramRunner.get(DEVICE)).toMatchObject({ version: 'step-runner 0.1', robot: { apiVersion: '7.0.2', systemVersion: '1.4.6' }, armLink: { up: false, clockOffsetMs: -12 }, state: 'running', runId: 'r1' });
		expect(h.lease.claims).toContain('step-program:r1');
		expect(M.StepProgramRun.get('r1')!.links.arm).toBe(false);
	});
	it('a renew that lands after the run ended gives the lease back', async () => {
		seedRun({ status: 'running' });
		// The run ends between the heartbeat's status read and its renew.
		const findById = M.StepProgramRun.findById.bind(M.StepProgramRun);
		let reads = 0;
		const spy = vi.spyOn(M.StepProgramRun, 'findById').mockImplementation((id: unknown) => {
			if (++reads === 2) M.StepProgramRun.docs.get('r1')!.status = 'completed';
			return findById(id);
		});
		try {
			await runnerHeartbeat(DEVICE, { state: 'running', runId: 'r1' });
		} finally {
			spy.mockRestore();
		}
		expect(h.lease.claims).toContain('step-program:r1');
		expect(h.lease.holder).toBeNull();
	});
	it('an idle runner with a silent active run fails it as lost', async () => {
		seedRun({ status: 'running', assignedAt: new Date(Date.now() - 120_000), lastEventAt: new Date(Date.now() - 120_000) });
		await runnerHeartbeat(DEVICE, { state: 'idle', runId: null });
		expect(M.StepProgramRun.get('r1')!).toMatchObject({ status: 'failed', error: 'Runner Lost The Run' });
	});
	it('a run whose journal the runner is still uploading is never called lost', async () => {
		seedRun({ status: 'running', assignedAt: new Date(Date.now() - 120_000), lastEventAt: new Date(Date.now() - 120_000) });
		await runnerHeartbeat(DEVICE, { state: 'idle', runId: null, pendingRunIds: ['r1'] });
		expect(M.StepProgramRun.get('r1')!.status).toBe('running');
		// The journal lands: the run ends as the runner says, the filled cart is advanced.
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), ev(2, 'cart', { cart: 1, outcome: 'filled' }), ev(3, 'run_state', { state: 'completed' })] as any);
		expect(M.StepProgramRun.get('r1')!.status).toBe('completed');
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'completed', filledBarcodes: ['CART-A'] })]);
	});
});

// ── Runner 0.5.0: the journal uploads at the end; the heartbeat carries the run ───

describe('runner 0.5.0: heartbeat-carried run state, journal at the end', () => {
	const summary = (over: Record<string, unknown> = {}) => ({ runId: 'r1', state: 'running', reason: null, controlSeq: 0, seq: 2, current: { ot2: null, arm: null }, ...over });
	const beat = (run: Record<string, unknown>, state = String(run.state)) => runnerHeartbeat(DEVICE, { deviceId: DEVICE, state, runId: 'r1', armLink: { up: true }, run });

	it('the heartbeat moves the live status, answers controls, shows the current steps and carries the newest control', async () => {
		seedRun({ status: 'queued', assignedAt: new Date() });
		await beat(summary({ state: 'preflight', seq: 1 }));
		expect(M.StepProgramRun.get('r1')!).toMatchObject({ status: 'preflight', stateSeq: 1, links: { bims: true } });
		await beat(summary({ state: 'running', seq: 2, current: { ot2: { stepId: 'ot2.c1.move', label: 'Move To Scan', at: new Date().toISOString() }, arm: null } }));
		const running = M.StepProgramRun.get('r1')!;
		expect(running).toMatchObject({ status: 'running', stateSeq: 2 });
		expect(running.current.ot2).toMatchObject({ stepId: 'ot2.c1.move', label: 'Move To Scan' });
		expect(running.lastEventAt).toBeInstanceOf(Date);
		expect(M.WaxFillingRun.get('w1')!.status).toBe('Running');
		expect(M.RobotArmMove.all()).toHaveLength(0); // no Movement Log rows until the journal lands

		await controlStepRun(USER, 'r1', 'pause');
		const r = await beat(summary({ state: 'running', seq: 2 }));
		expect(r.control).toEqual({ runId: 'r1', seq: 1, action: 'pause' });
		expect((await getStepRun('r1'))!.control).toEqual({ seq: 1, action: 'pause', acked: false });
		await beat(summary({ state: 'paused', reason: 'Operator Pause', controlSeq: 1, seq: 7 }));
		const view = (await getStepRun('r1'))!;
		expect(view.status).toBe('paused');
		expect(view.control).toEqual({ seq: 1, action: 'pause', acked: true });
		expect(M.AuditLog.all().filter((a: any) => a.action === 'step_program.run_state').map((a: any) => a.newData.state)).toEqual(['preflight', 'paused']);
		// An older summary (a heartbeat that crossed a newer one) never moves it back.
		await beat(summary({ state: 'running', seq: 5 }));
		expect(M.StepProgramRun.get('r1')!.status).toBe('paused');
	});

	it('the pause reason is kept while paused and dropped on resume (heartbeat and event)', async () => {
		seedRun({ status: 'running', assignedAt: new Date(), stateSeq: 2 });
		await beat(summary({ state: 'paused', reason: 'No Tip Detected', seq: 3 }));
		expect((await getStepRun('r1'))!.pauseReason).toBe('No Tip Detected');
		await beat(summary({ state: 'running', seq: 4 }));
		expect((await getStepRun('r1'))!.pauseReason).toBeNull();
		await runnerEvents(DEVICE, 'r1', [{ seq: 5, at: new Date().toISOString(), track: 'runner', stepId: null, kind: 'run_state', ok: true, detail: { state: 'paused', reason: 'No Tip Detected' } }] as any);
		expect((await getStepRun('r1'))!.pauseReason).toBe('No Tip Detected');
		await runnerEvents(DEVICE, 'r1', [{ seq: 6, at: new Date().toISOString(), track: 'runner', stepId: null, kind: 'run_state', ok: true, detail: { state: 'running' } }] as any);
		expect((await getStepRun('r1'))!.pauseReason).toBeNull();
	});

	it('a terminal state on the heartbeat is never taken: the end and its effects wait for the whole journal', async () => {
		seedRun({ status: 'running', stateSeq: 2 });
		await beat(summary({ state: 'completed', seq: 20 }), 'completed');
		expect(M.StepProgramRun.get('r1')!.status).toBe('running');
		expect(M.StepProgramRun.get('r1')!.finalizedAt ?? null).toBeNull();
		expect(h.finalize).toEqual([]);
	});

	it('the journal uploaded at the end replays without moving the status back, then ends and finalizes once', async () => {
		seedRun({ status: 'queued' });
		await beat(summary({ state: 'running', seq: 9 }));
		await runnerEvents(DEVICE, 'r1', [ev(1, 'run_state', { state: 'preflight' }), ev(2, 'run_state', { state: 'running' }), ev(7, 'run_state', { state: 'paused', controlSeq: 0 })] as any);
		expect(M.StepProgramRun.get('r1')!).toMatchObject({ status: 'running', stateSeq: 9, eventCount: 3 });
		await runnerEvents(DEVICE, 'r1', [
			ev(9, 'run_state', { state: 'running' }),
			ev(10, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }),
			ev(11, 'cart', { cart: 1, outcome: 'filled' }),
			ev(12, 'run_state', { state: 'completed' })
		] as any);
		expect(h.attach).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
		expect(M.StepProgramRun.get('r1')!.status).toBe('completed');
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'completed', filledBarcodes: ['CART-A'] })]);
	});

	it('each cart outcome keeps its event time, not the time the journal landed', async () => {
		seedRun({ status: 'running', stateSeq: 2 });
		const bad = { ...ev(4, 'cart', { cart: 2, outcome: 'skipped' }), at: 'not a time' };
		const before = Date.now();
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), ev(2, 'cart', { cart: 1, outcome: 'filled' }), ev(3, 'cart', { cart: 2, barcode: 'CART-B', decision: 'skip' }), bad] as any);
		const run = M.StepProgramRun.get('r1')!;
		expect(new Date(run.cartOutcomes[0].outcomeAt).toISOString()).toBe(ev(2, 'cart').at);
		// A bad event time falls back to the upload time.
		expect(new Date(run.cartOutcomes[1].outcomeAt).getTime()).toBeGreaterThanOrEqual(before);
	});

	it('a journal that lands after the lease expired is still accepted and finalized once, at the time the run ended', async () => {
		const started = new Date(Date.now() - 3 * 3600_000);
		const endAt = new Date(started.getTime() + 20 * 60_000);
		seedRun({ status: 'running', startedAt: started, assignedAt: started, lastEventAt: new Date(started.getTime() + 15 * 60_000), stateSeq: 2 });
		// The internet was down for hours: the lease ran out and someone else holds the arm now.
		h.lease.holder = 'robot-arm:return-home';
		// The runner comes back idle with the run's journal still to send: not lost.
		await runnerHeartbeat(DEVICE, { deviceId: DEVICE, state: 'idle', runId: null, pendingRunIds: ['r1'] });
		expect(M.StepProgramRun.get('r1')!.status).toBe('running');
		const at = (seq: number) => new Date(endAt.getTime() - (20 - seq) * 1000).toISOString();
		const late = (seq: number, kind: string, detail: Record<string, unknown>) => ({ ...ev(seq, kind, detail), at: at(seq) });
		const first = await runnerEvents(DEVICE, 'r1', [late(3, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), late(4, 'cart', { cart: 1, outcome: 'filled' })] as any);
		expect(first.accepted).toBe(2);
		const last = [late(5, 'tips', { used: ['F1'], nextTipIndex: 6 }), late(20, 'run_state', { state: 'completed' })];
		expect((await runnerEvents(DEVICE, 'r1', last as any)).accepted).toBe(2);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.status).toBe('completed');
		expect(new Date(run.endedAt).toISOString()).toBe(endAt.toISOString());
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'completed', filledBarcodes: ['CART-A'] })]);
		expect(h.lease.holder).toBe('robot-arm:return-home'); // never taken from its holder
		// The same batch again (its answer was lost) and the next heartbeats: no second end.
		expect((await runnerEvents(DEVICE, 'r1', last as any)).accepted).toBe(0);
		await runnerHeartbeat(DEVICE, { deviceId: DEVICE, state: 'idle', runId: null, pendingRunIds: [] });
		expect(h.finalize).toHaveLength(1);
		expect(M.StepProgramRun.get('r1')!.status).toBe('completed');
	});

	it('a run BIMS ended while its runner was offline is not ended again when the journal lands', async () => {
		const old = new Date(Date.now() - 10 * 60_000);
		seedRun({ status: 'running', stateSeq: 2, lastEventAt: old });
		M.StepProgramRunner.reset([{ _id: DEVICE, lastSeenAt: old }]);
		const v = await controlStepRun(USER, 'r1', 'stop');
		expect(v.status).toBe('stopped');
		expect(h.finalize).toHaveLength(1);
		await runnerEvents(DEVICE, 'r1', [ev(3, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), ev(4, 'run_state', { state: 'completed' })] as any);
		expect(M.StepProgramRun.get('r1')!.status).toBe('stopped');
		expect(h.finalize).toHaveLength(1);
		expect(h.attach).toEqual([]);
	});

	it('a run BIMS ended first: the full journal that lands later records every fill once, keeps the status', async () => {
		seedRun({ status: 'running', stateSeq: 2, testMode: true });
		await recoverStepRun(USER, 'robot-b14');
		const ended = M.StepProgramRun.get('r1')!;
		expect(ended.status).toBe('failed');
		expect(h.finalize).toEqual([expect.objectContaining({ filledBarcodes: [] })]);
		const journal = [
			ev(1, 'run_state', { state: 'preflight' }),
			ev(2, 'run_state', { state: 'running' }),
			ev(3, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }),
			ev(4, 'cart', { cart: 1, outcome: 'filled' }),
			ev(5, 'cart', { cart: 2, barcode: 'CART-B', decision: 'fill' }),
			ev(6, 'cart', { cart: 2, outcome: 'skipped' }),
			ev(7, 'tips', { used: ['F1', 'F2'], nextTipIndex: 7 }),
			ev(8, 'run_state', { state: 'stopped', reason: 'Recover' })
		];
		// Two batches, then the whole journal again (a lost answer; a runner that ran it already).
		await runnerEvents(DEVICE, 'r1', journal.slice(0, 4) as any);
		await runnerEvents(DEVICE, 'r1', journal.slice(4) as any);
		await runnerEvents(DEVICE, 'r1', journal as any);
		expect(h.late).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
		expect(h.attach).toEqual([]);
		const run = M.StepProgramRun.get('r1')!;
		expect(run).toMatchObject({ status: 'failed', error: ended.error, eventCount: 8 });
		expect(new Date(run.endedAt).getTime()).toBe(new Date(ended.endedAt).getTime());
		expect(run.cartOutcomes[0]).toMatchObject({ barcode: 'CART-A', decision: 'fill', outcome: 'filled', attached: true });
		expect(run.cartOutcomes[0].lateRecordedAt).toBeInstanceOf(Date);
		expect(run.cartOutcomes[1]).toMatchObject({ barcode: 'CART-B', outcome: 'skipped' });
		expect(run.cartOutcomes[1].attached).toBeFalsy();
		expect(M.WaxFillingRun.get('w1')!.pipetteTipState.after).toMatchObject({ nextTipIndex: 7 });
		expect(h.finalize).toHaveLength(1);
		expect(M.RobotArmMove.all()).toHaveLength(8);
		expect(M.AuditLog.all().filter((a: any) => a.action === 'step_program.cart_late_recorded')).toHaveLength(1);
	});

	it('the same late fill uploaded twice concurrently (a reset appliedThroughSeq) is recorded once', async () => {
		seedRun({ status: 'stopped', error: 'Stopped In BIMS: Runner Silent', finalizedAt: new Date(), endedAt: new Date() });
		const batch = [ev(3, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), ev(4, 'cart', { cart: 1, outcome: 'filled' })];
		await Promise.all([runnerEvents(DEVICE, 'r1', batch as any), runnerEvents(DEVICE, 'r1', batch as any)]);
		M.StepProgramRun.docs.get('r1')!.appliedThroughSeq = 0;
		await runnerEvents(DEVICE, 'r1', batch as any);
		expect(h.late).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
		expect(M.StepProgramRun.get('r1')!.status).toBe('stopped');
	});

	it('a late fill the cart side refuses is kept as Not Recorded; a database error lets the retry record it', async () => {
		seedRun({ status: 'stopped', finalizedAt: new Date(), endedAt: new Date(), error: 'x' });
		h.attachFail = 'Cartridge CART-A is at "wax_filled"';
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), ev(2, 'cart', { cart: 1, outcome: 'filled' })] as any);
		expect(M.StepProgramRun.get('r1')!.cartOutcomes[0].reason).toBe('Not Recorded: Cartridge CART-A is at "wax_filled"');
		h.attachFail = null;
		seedRun({ status: 'stopped', finalizedAt: new Date(), endedAt: new Date(), error: 'x' });
		const { recordLateFill } = await import('./cart-effects');
		vi.mocked(recordLateFill).mockImplementationOnce(async () => {
			throw new Error('db hiccup');
		});
		const batch = [ev(1, 'cart', { cart: 1, barcode: 'CART-B', decision: 'fill' }), ev(2, 'cart', { cart: 1, outcome: 'filled' })];
		await expect(runnerEvents(DEVICE, 'r1', batch as any)).rejects.toThrow('db hiccup');
		await runnerEvents(DEVICE, 'r1', batch as any);
		expect(h.late).toEqual([{ barcode: 'CART-B', waxRunId: 'w1' }]);
	});

	it('a late fill for a run whose end effects are not recorded yet waits for them, then lands', async () => {
		seedRun({ status: 'stopped', endedAt: new Date(), error: 'x', finalizedAt: null, finalizeClaimAt: new Date() });
		const batch = [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }), ev(2, 'cart', { cart: 1, outcome: 'filled' })];
		expect(await refusal(runnerEvents(DEVICE, 'r1', batch as any))).toBe('503 Run End Still Being Recorded');
		expect(h.late).toEqual([]);
		M.StepProgramRun.docs.get('r1')!.finalizeClaimAt = null;
		await runnerEvents(DEVICE, 'r1', batch as any);
		expect(h.finalize).toHaveLength(1);
		expect(h.late).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
	});

	it('a runner uploading its journal at the end of a run is not idle: the run is never called lost', async () => {
		seedRun({ status: 'running', assignedAt: new Date(Date.now() - 120_000), lastEventAt: new Date(Date.now() - 120_000) });
		await runnerHeartbeat(DEVICE, { deviceId: DEVICE, state: 'uploading', runId: 'r1', pendingRunIds: ['r1'] });
		expect(M.StepProgramRun.get('r1')!.status).toBe('running');
		expect(M.StepProgramRunner.get(DEVICE)).toMatchObject({ state: 'uploading', runId: 'r1' });
	});
});

// ── Recover and Cancel during a step run (spec §14.19, §14.20) ────────────────

describe('recoverStepRun', () => {
	it('fails the run in BIMS with Recover, tells the runner abort (not stop) and leaves the carts', async () => {
		freshRunner();
		seedRun({ status: 'running', cartOutcomes: [{ cart: 1, barcode: 'CART-A', decision: 'fill', attached: true, outcome: 'filled' }, { cart: 2 }] });
		const v = await recoverStepRun(USER, 'robot-b14');
		expect(v).toMatchObject({ status: 'failed', error: 'Recover', control: { seq: 1, action: 'abort', acked: false } });
		expect(await runnerControl(DEVICE, 'r1', 0, 0)).toEqual({ seq: 1, action: 'abort' });
		// The end effects close the wax run but sort no cart.
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'failed', waxRunId: 'w1', recordsCarts: false, reason: 'Recover' })]);
		expect(h.lease.releases).toContain('step-program:r1');
		const audits = M.AuditLog.all().map((a: any) => a.action);
		expect(audits).toEqual(expect.arrayContaining(['step_program.run_end_bims', 'step_program.recover', 'step_program.run_end']));
		// The runner's late events never sort the carts afterwards.
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 2, outcome: 'filled' }), ev(2, 'run_state', { state: 'failed', reason: 'Recover', controlSeq: 1 })] as any);
		expect(h.finalize).toHaveLength(1);
		expect(M.StepProgramRun.get('r1')!.status).toBe('failed');
		expect((await getStepRun('r1'))!.control).toMatchObject({ action: 'abort', acked: true });
	});

	it('returns null and writes nothing when no step run is active', async () => {
		seedRun({ status: 'completed' });
		expect(await recoverStepRun(USER, 'robot-b14')).toBeNull();
		expect(M.StepProgramRun.get('r1')!.control).toEqual([]);
		expect(h.finalize).toEqual([]);
		expect(M.AuditLog.all()).toEqual([]);
	});

	it('an operator cannot send abort as a control', async () => {
		seedRun({ status: 'running' });
		expect(await refusal(controlStepRun(USER, 'r1', 'abort'))).toBe('400 Unknown Action');
	});
});

describe('cancelStepRun', () => {
	it('sends the normal Stop; the carts are sorted only when the runner reports the run stopped', async () => {
		freshRunner();
		seedRun({ status: 'running' });
		const r = await cancelStepRun(USER, { robotId: 'robot-b14', waxRunId: 'w1' });
		expect(r).toMatchObject({ stopAlreadySent: false, stepRun: { status: 'running', control: { seq: 1, action: 'stop' } } });
		expect(h.finalize).toEqual([]);   // nothing sorted while the runner is still stopping
		// The runner's last fill lands, then its Safe Stop ends the run.
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill' }),
			ev(2, 'run_state', { state: 'stopping', reason: 'Operator Stop', controlSeq: 1 }),
			ev(3, 'cart', { cart: 1, outcome: 'filled' }),
			ev(4, 'run_state', { state: 'stopped', reason: 'Operator Stop' })
		] as any);
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'stopped', recordsCarts: true, filledBarcodes: ['CART-A'], waxRunId: 'w1' })]);
		expect(M.AuditLog.all().map((a: any) => a.action)).toContain('step_program.cancel');
	});

	it('a second Cancel is not an error while the Stop is on its way', async () => {
		freshRunner();
		seedRun({ status: 'stopping', control: [{ seq: 1, action: 'stop', at: new Date(), ackedAt: new Date() }], controlSeq: 1, lastEventAt: new Date() });
		const r = await cancelStepRun(USER, { robotId: 'robot-b14', waxRunId: 'w1' });
		expect(r).toMatchObject({ stopAlreadySent: true, stepRun: { status: 'stopping' } });
	});

	it('a silent runner: the run is ended in BIMS and sorted with what BIMS knows', async () => {
		const old = new Date(Date.now() - 10 * 60_000);
		M.StepProgramRunner.reset([{ _id: DEVICE, lastSeenAt: old }]);
		seedRun({ status: 'running', startedAt: old, lastEventAt: old, cartOutcomes: [{ cart: 1, barcode: 'CART-A', decision: 'fill', outcome: 'filled' }, { cart: 2 }] });
		const r = await cancelStepRun(USER, { robotId: 'robot-b14', waxRunId: 'w1' });
		expect(r.stepRun).toMatchObject({ status: 'stopped', error: 'Stopped In BIMS: Runner Silent' });
		expect(h.finalize).toEqual([expect.objectContaining({ status: 'stopped', recordsCarts: true, filledBarcodes: ['CART-A'] })]);
	});

	it('refuses when the active step run owns another wax run', async () => {
		seedRun({ status: 'running' });
		expect(await refusal(cancelStepRun(USER, { robotId: 'robot-b14', waxRunId: 'w-other' }))).toBe('409 Step Program Run Active');
		expect(M.StepProgramRun.get('r1')!.control).toEqual([]);
	});
});

// ── Cart Check Pre-fetched (§14.22) ────────────────────────────────────────

function prefetchedProgramJson(maxAgeS = 900): string {
	const p = tinyProgram() as any;
	const walk = (steps: any[]) => {
		for (const st of steps) {
			if (st.type === 'checkCart') st.prefetch = { maxAgeS };
			if (st.type === 'ifDecision') {
				walk(st.fill);
				walk(st.skip);
			}
		}
	};
	walk(p.tracks.ot2);
	return JSON.stringify(p);
}

describe('runnerHeartbeat: Pre-fetched cart list refresh', () => {
	const old = () => ({ schema: 'bims.cart-snapshot/1', takenAt: new Date(Date.now() - 120_000), eligible: 1, complete: true, maxAgeS: 900 });
	it('matches the runner list hash (sorted, newline-joined sha1)', () => {
		expect(cartListHash(['b', 'a'])).toBe(crypto.createHash('sha1').update('a' + String.fromCharCode(10) + 'b').digest('hex'));
	});
	it('sends the new list only when the Pi hash differs, at most once a minute', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson(900), cartSnapshot: old() });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }, { _id: 'CART-B', status: 'backing' }]);
		const r = await runnerHeartbeat(DEVICE, { state: 'running', runId: 'r1', cartsHash: cartListHash(['CART-A']) });
		expect(r.cartRefresh).toMatchObject({ runId: 'r1', hash: cartListHash(['CART-A', 'CART-B']), eligible: ['CART-A', 'CART-B'], complete: true });
		expect(M.StepProgramRun.get('r1')!.cartSnapshot).toMatchObject({ refreshes: 1, changes: 1, eligible: 2 });
		const again = await runnerHeartbeat(DEVICE, { state: 'running', runId: 'r1', cartsHash: cartListHash(['CART-A']) });
		expect(again.cartRefresh).toBeUndefined();
	});
	it('an unchanged list answers with the hash only, so the Pi just resets its age', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson(900), cartSnapshot: old() });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		const r = await runnerHeartbeat(DEVICE, { state: 'running', runId: 'r1', cartsHash: cartListHash(['CART-A']) });
		expect(r.cartRefresh).toMatchObject({ hash: cartListHash(['CART-A']) });
		expect(r.cartRefresh!.eligible).toBeUndefined();
		expect(M.StepProgramRun.get('r1')!.cartSnapshot.changes).toBeUndefined();
	});
	it('dry, barcode-present-only and hashless heartbeats get nothing', async () => {
		seedRun({ status: 'running', fluid: 'dry', programJson: prefetchedProgramJson(900), cartSnapshot: old() });
		expect((await runnerHeartbeat(DEVICE, { state: 'running', runId: 'r1', cartsHash: 'x' })).cartRefresh).toBeUndefined();
		seedRun({ status: 'running', scanPresenceOnly: true, programJson: prefetchedProgramJson(900), cartSnapshot: old() });
		expect((await runnerHeartbeat(DEVICE, { state: 'running', runId: 'r1', cartsHash: 'x' })).cartRefresh).toBeUndefined();
		seedRun({ status: 'running', programJson: prefetchedProgramJson(900), cartSnapshot: old() });
		expect((await runnerHeartbeat(DEVICE, { state: 'running', runId: 'r1' })).cartRefresh).toBeUndefined();
	});
});

const piBasis = (rule = 'eligible') => ({ mode: 'prefetched', rule, snapshotTakenAt: '2026-12-04T12:00:00.000Z', snapshotAgeS: 12.3 });

describe('Speed defaults (2026-12-08)', () => {
	const base = { carts: 2, fluid: 'wax' };
	it('no final home, lookahead 3, touch tip 60 mm/s radius 1; explicit values still win', () => {
		expect(cleanCompileOptions(base)).toMatchObject({ finalHome: false, lookahead: 3, touchTipSpeed: 60, touchTipRadius: 1 });
		expect(cleanCompileOptions({ ...base, finalHome: true, lookahead: 1, touchTipSpeed: '30', touchTipRadius: '0.5' })).toMatchObject({ finalHome: true, lookahead: 1, touchTipSpeed: 30, touchTipRadius: 0.5 });
		expect(() => cleanCompileOptions({ ...base, touchTipSpeed: 0 })).toThrow('Touch Tip Speed Must Be 1 To 80 mm/s');
		expect(() => cleanCompileOptions({ ...base, touchTipRadius: 5 })).toThrow('Touch Tip Radius Must Be 0.1 To 1');
	});
});

describe('Cart Check option', () => {
	const base = { carts: 2, fluid: 'wax' };
	it('Live (absent, empty or explicit) adds nothing to the options; Pre-fetched adds the option and its max age', () => {
		const live = cleanCompileOptions(base);
		expect(Object.keys(live)).not.toContain('cartCheck');
		expect(cleanCompileOptions({ ...base, cartCheck: 'live', cartCheckMaxAgeS: 900 })).toEqual(live);
		expect(cleanCompileOptions({ ...base, cartCheck: '' })).toEqual(live);
		expect(cleanCompileOptions({ ...base, cartCheck: 'prefetched' })).toEqual({ ...live, cartCheck: 'prefetched', cartCheckMaxAgeS: 1800 });
		expect(cleanCompileOptions({ ...base, cartCheck: 'prefetched', cartCheckMaxAgeS: '600' })).toMatchObject({ cartCheckMaxAgeS: 600 });
		expect(() => cleanCompileOptions({ ...base, cartCheck: 'prefetched', cartCheckMaxAgeS: 10 })).toThrow('Snapshot Max Age Must Be 60 To 14400 s');
		expect(() => cleanCompileOptions({ ...base, cartCheck: 'maybe' })).toThrow('Cart Check Must Be Live Or Pre-fetched');
	});
});

describe('Cart Check Pre-fetched: the snapshot', () => {
	it('a Pre-fetched run is handed every backed cart with the assignment; the run keeps a summary', async () => {
		seedRun({ programJson: prefetchedProgramJson(900) });
		M.CartridgeRecord.reset([
			{ _id: 'CART-B', status: 'backing' },
			{ _id: 'CART-A', status: 'backing' },
			{ _id: 'DONE', status: 'wax_filled' }
		]);
		const a = await runnerAssignment(DEVICE, 0);
		expect(a!.cartSnapshot).toMatchObject({ schema: 'bims.cart-snapshot/1', recordsCarts: true, testMode: false, eligible: ['CART-A', 'CART-B'], complete: true });
		expect(M.StepProgramRun.get('r1')!.cartSnapshot).toMatchObject({ eligible: 2, complete: true, maxAgeS: 900 });
		expect(M.AuditLog.all().some((r) => r.action === 'step_program.cart_snapshot')).toBe(true);
	});
	it('a backed cart whose open bucket pass attachCart would refuse is left out, so the Pi asks live', async () => {
		seedRun({ programJson: prefetchedProgramJson(900) });
		M.CartridgeRecord.reset([
			{ _id: 'CART-A', status: 'backing' },
			{ _id: 'CART-B', status: 'backing' }
		]);
		h.bucketRefusals.set('CART-B', 'Bucket B1 #2: B1 #2 is at Unpressed');
		const a = await runnerAssignment(DEVICE, 0);
		expect(a!.cartSnapshot).toMatchObject({ eligible: ['CART-A'], complete: true });
		expect(M.StepProgramRun.get('r1')!.cartSnapshot).toMatchObject({ eligible: 1 });
	});
	it('handing the same queued run out again gives a fresh snapshot but keeps the first summary and one audit row', async () => {
		seedRun({ programJson: prefetchedProgramJson(900) });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		const first = await runnerAssignment(DEVICE, 0);
		const firstTakenAt = M.StepProgramRun.get('r1')!.cartSnapshot.takenAt;
		await new Promise((r) => setTimeout(r, 5));
		M.CartridgeRecord.reset([
			{ _id: 'CART-A', status: 'backing' },
			{ _id: 'CART-B', status: 'backing' }
		]);
		const again = await runnerAssignment(DEVICE, 0);
		expect(again!.cartSnapshot!.eligible).toEqual(['CART-A', 'CART-B']);
		expect(again!.cartSnapshot!.takenAt > first!.cartSnapshot!.takenAt).toBe(true);
		const summary = M.StepProgramRun.get('r1')!.cartSnapshot;
		expect(new Date(summary.takenAt).getTime()).toBe(new Date(firstTakenAt).getTime());
		expect(summary).toMatchObject({ eligible: 1, handouts: 2 });
		expect(new Date(summary.lastTakenAt).toISOString()).toBe(again!.cartSnapshot!.takenAt);
		expect(M.AuditLog.all().filter((r) => r.action === 'step_program.cart_snapshot')).toHaveLength(1);
	});
	it('a dry run gets a snapshot with no carts and no lookup', async () => {
		seedRun({ programJson: prefetchedProgramJson(), fluid: 'dry' });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		const a = await runnerAssignment(DEVICE, 0);
		expect(a!.cartSnapshot).toMatchObject({ recordsCarts: false, eligible: [] });
	});
	it('a Live run gets no snapshot and the run is untouched by it', async () => {
		seedRun();
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		const a = await runnerAssignment(DEVICE, 0);
		expect(a).not.toHaveProperty('cartSnapshot');
		expect(M.StepProgramRun.get('r1')!).not.toHaveProperty('cartSnapshot');
		expect(M.CartridgeRecord.calls.filter((c) => c.op === 'find')).toEqual([]);
	});
});

describe('Cart Check Pre-fetched: BIMS re-checks every Pi decision', () => {
	it('a Pi fill BIMS agrees with is recorded as before; no flag', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson() });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() })] as any);
		expect(h.attach).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0]).toMatchObject({ decision: 'fill', attached: true, basis: { mode: 'prefetched', rule: 'eligible' }, recheck: { decision: 'fill', agrees: true } });
		expect(run.checkDisagreements).toBeUndefined();
		expect(M.BimsAnomaly.all()).toEqual([]);
		expect((await getStepRun('r1'))!.cartOutcomes[0]).toMatchObject({ decidedOnPi: true });
	});

	it('a Pi fill BIMS would have skipped is flagged and not recorded; the cart is left as it is', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson() });
		h.problem = 'Cartridge CART-A is at "wax_filled" — only backed carts (status backing) can be wax filled.';
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() })] as any);
		expect(h.attach).toEqual([]);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0]).toMatchObject({ decision: 'fill', recheck: { decision: 'skip', agrees: false } });
		expect(run.cartOutcomes[0].attached).toBeFalsy();
		expect(run.cartOutcomes[0].reason).toContain('Not Recorded: Cartridge CART-A');
		expect(run.checkDisagreements).toBe(1);
		expect(M.AuditLog.all().filter((r) => r.action === 'step_program.cart_check_disagrees')).toHaveLength(1);
		expect(M.BimsAnomaly.all()).toEqual([expect.objectContaining({ kind: 'other', targetType: 'StepProgramRunCart', targetId: 'r1:1', severity: 'warning' })]);
		const view = (await getStepRun('r1'))!;
		expect(view.checkDisagreements).toBe(1);
		expect(view.cartOutcomes[0].checkDisagrees).toMatchObject({ decision: 'skip' });
		// The same batch again (a retry): checked once, flagged once.
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() })] as any);
		expect(M.AuditLog.all().filter((r) => r.action === 'step_program.cart_check_disagrees')).toHaveLength(1);
	});

	it('a Pi fill whose attach the bucket side refuses is flagged (Live would have skipped)', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson() });
		h.attachFail = 'Bucket B1 #2: pass closed';
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() })] as any);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0].recheck).toMatchObject({ decision: 'skip', reason: 'Bucket B1 #2: pass closed', agrees: false });
		expect(run.checkDisagreements).toBe(1);
	});

	it('a Pi skip BIMS would have filled is flagged; nothing is attached', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson() });
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() }),
			ev(2, 'cart', { cart: 2, barcode: 'CART-B', decision: 'skip', reason: 'x', basis: piBasis('repeat') })
		] as any);
		expect(h.attach).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[1].recheck).toMatchObject({ decision: 'fill', agrees: false });
		expect(run.checkDisagreements).toBe(1);
	});

	it('a repeat skip agrees: the barcode is already on this run from an earlier cart', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson() });
		h.attachMovesCart = true;
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() }),
			ev(2, 'cart', { cart: 2, barcode: 'CART-A', decision: 'skip', reason: 'r', basis: piBasis('repeat') })
		] as any);
		expect(h.attach).toEqual([{ barcode: 'CART-A', waxRunId: 'w1' }]);
		expect(M.CartridgeRecord.get('CART-A')).toMatchObject({ status: 'wax_filling', waxFilling: { runId: 'w1' } });
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0]).toMatchObject({ attached: true, recheck: { decision: 'fill', agrees: true } });
		expect(run.cartOutcomes[1].recheck).toMatchObject({ decision: 'skip', agrees: true });
		expect(run.cartOutcomes[1].recheck.reason).toBe('Cartridge CART-A is at "wax_filling" — only backed carts (status backing) can be wax filled.');
		expect(run.checkDisagreements).toBeUndefined();
	});

	it('a retried batch: cart 1 already on this run is still a fill, cart 2 still the repeat skip', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson() });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'wax_filling', waxFilling: { runId: 'w1' } }]);
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() }),
			ev(2, 'cart', { cart: 2, barcode: 'CART-A', decision: 'skip', reason: 'r', basis: piBasis('repeat') })
		] as any);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0].recheck).toMatchObject({ decision: 'fill', agrees: true });
		expect(run.cartOutcomes[1].recheck).toMatchObject({ decision: 'skip', agrees: true });
		expect(run.checkDisagreements).toBeUndefined();
	});

	it('a repeat skip after a fill the bucket side refused agrees: Live would have skipped both', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson() });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		h.bucketRefusals.set('CART-A', 'Bucket B1 #2: B1 #2 is at Unpressed');
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() }),
			ev(2, 'cart', { cart: 2, barcode: 'CART-A', decision: 'skip', reason: 'r', basis: piBasis('repeat') })
		] as any);
		expect(h.attach).toEqual([]);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0].recheck).toMatchObject({ decision: 'skip', reason: 'Bucket B1 #2: B1 #2 is at Unpressed', agrees: false });
		expect(run.cartOutcomes[0].reason).toBe('Not Recorded: Bucket B1 #2: B1 #2 is at Unpressed');
		expect(run.cartOutcomes[1].recheck).toMatchObject({ decision: 'skip', agrees: true });
		expect(run.checkDisagreements).toBe(1);
		expect(M.BimsAnomaly.all()).toHaveLength(1);
	});

	it('a Pi fill that uploads after BIMS ended the run is still re-checked against live data (runner 0.5.0)', async () => {
		seedRun({ status: 'stopped', endedAt: new Date(), error: 'Stopped In BIMS: Runner Silent', programJson: prefetchedProgramJson() });
		M.CartridgeRecord.reset([
			{ _id: 'CART-A', status: 'backing' },
			{ _id: 'CART-B', status: 'backing' }
		]);
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() }),
			ev(2, 'cart', { cart: 2, barcode: '', decision: 'skip', reason: 'No Barcode Read', basis: piBasis('no-barcode') })
		] as any);
		// A decision alone records nothing on the cart: only a reported fill does (see the late journal tests).
		expect(h.attach).toEqual([]);
		expect(h.late).toEqual([]);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0].recheck).toMatchObject({ decision: 'fill', agrees: true });
		expect(run.cartOutcomes[0].attached).toBeFalsy();
		expect(run.cartOutcomes[1].recheck).toMatchObject({ decision: 'skip', agrees: true });
		expect(run.checkDisagreements).toBeUndefined();
		expect(M.BimsAnomaly.all()).toEqual([]);
		expect(run.status).toBe('stopped');
	});

	it('a late Pi fill BIMS would have skipped is still flagged, and its fill is not recorded', async () => {
		seedRun({ status: 'stopped', endedAt: new Date(), error: 'Stopped In BIMS: Runner Silent', finalizedAt: new Date(), programJson: prefetchedProgramJson() });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'wax_filled' }]);
		h.problem = 'Cartridge CART-A is at "wax_filled"';
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null, basis: piBasis() }),
			ev(2, 'cart', { cart: 1, outcome: 'filled' })
		] as any);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0].recheck).toMatchObject({ decision: 'skip', agrees: false });
		expect(run.cartOutcomes[0].outcome).toBe('filled');
		expect(h.late).toEqual([]);
		expect(run.checkDisagreements).toBe(1);
	});

	it('a Live fill event after the run ended is still neither attached nor flagged', async () => {
		seedRun({ status: 'stopped', endedAt: new Date(), programJson: prefetchedProgramJson() });
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		await runnerEvents(DEVICE, 'r1', [ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'fill', reason: null })] as any);
		expect(h.attach).toEqual([]);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0]).not.toHaveProperty('recheck');
		expect(run.cartOutcomes[0].reason).toBeUndefined();
		expect(run.checkDisagreements).toBeUndefined();
		expect(M.BimsAnomaly.all()).toEqual([]);
	});

	it('a live-asked decision (basis live) and a Live event (no basis) are not re-checked', async () => {
		seedRun({ status: 'running', programJson: prefetchedProgramJson() });
		h.problem = 'would refuse';
		await runnerEvents(DEVICE, 'r1', [
			ev(1, 'cart', { cart: 1, barcode: 'CART-A', decision: 'skip', reason: 'BIMS Offline', basis: { mode: 'live', why: 'unknown-barcode', snapshotTakenAt: null, snapshotAgeS: null } }),
			ev(2, 'cart', { cart: 2, barcode: 'CART-B', decision: 'skip', reason: 'BIMS Offline' })
		] as any);
		const run = M.StepProgramRun.get('r1')!;
		expect(run.cartOutcomes[0].basis).toMatchObject({ mode: 'live', why: 'unknown-barcode' });
		expect(run.cartOutcomes[0].recheck).toBeUndefined();
		expect(run.cartOutcomes[1]).not.toHaveProperty('basis');
		expect(run.cartOutcomes[1]).not.toHaveProperty('recheck');
		expect(M.AuditLog.all().filter((r) => r.action === 'step_program.cart_check_disagrees')).toEqual([]);
	});
});

describe('runner 0.6.0: floor helper (local) controls from the journal', () => {
	const local = (seq: number, localSeq: number, action: string, by: Record<string, unknown> = { username: 'sam' }, state = 'running') =>
		ev(seq, 'note', { text: `Local Control: ${action}`, control: { source: 'local', seq: localSeq, action, by, at: Date.UTC(2026, 11, 4, 11, 59, localSeq), state } });
	const audits = () => M.AuditLog.all().filter((a: any) => a.action === 'step_program.control');

	it('reads only well-formed local control notes', () => {
		expect(localControlOf(local(3, 1, 'pause') as any)).toMatchObject({ seq: 1, action: 'pause', by: { username: 'sam', _id: null }, state: 'running' });
		expect(localControlOf(local(3, 2, 'retryTip:C4') as any)?.action).toBe('retryTip:C4');
		expect(localControlOf(ev(3, 'note', { text: 'Grab Tip From C4' }) as any)).toBeNull();
		expect(localControlOf(local(3, 1, 'retryTip:Z9') as any)).toBeNull();
		expect(localControlOf(local(3, 0, 'pause') as any)).toBeNull();
		expect(localControlOf(ev(3, 'note', { control: { source: 'bims', seq: 1, action: 'pause' } }) as any)).toBeNull();
		expect(localControlOf(ev(3, 'run_state', { control: { source: 'local', seq: 1, action: 'pause' } }) as any)).toBeNull();
	});

	it('each local control gets the audit row a cloud control gets, once, and stays out of the BIMS control list', async () => {
		seedRun({ status: 'running' });
		await controlStepRun(USER, 'r1', 'pause'); // a cloud control: seq 1
		const batch = [
			ev(1, 'run_state', { state: 'running', controlSeq: 0, localControlSeq: 0 }),
			local(2, 1, 'resume', { username: 'sam', _id: 'u2' }),
			ev(3, 'run_state', { state: 'running', controlSeq: 0, localControlSeq: 1 }),
			local(4, 2, 'stop'),
			ev(5, 'run_state', { state: 'stopping', reason: 'Operator Stop', controlSeq: 0, localControlSeq: 2 })
		];
		await runnerEvents(DEVICE, 'r1', batch as any);
		const rows = audits();
		// The cloud one, then the two local ones, by the operators who pressed them.
		expect(rows).toHaveLength(3);
		expect(rows[1]).toMatchObject({ tableName: 'step_program_runs', recordId: 'r1', changedBy: 'sam', newData: { action: 'resume', seq: null, localSeq: 1, source: 'local', status: 'running', userId: 'u2', eventSeq: 2 } });
		expect(rows[2]).toMatchObject({ changedBy: 'sam', newData: { action: 'stop', localSeq: 2, source: 'local', userId: 'floor-helper' } });
		const run = M.StepProgramRun.get('r1')!;
		expect(run.localControls.map((c: any) => [c.seq, c.action, c.by.username, c.eventSeq])).toEqual([
			[1, 'resume', 'sam', 2],
			[2, 'stop', 'sam', 4]
		]);
		expect(run.localControlSeq).toBe(2);
		// The BIMS control list and its seq are untouched; local seq 1 never acked BIMS seq 1 (only the action-matching stop/pause rules apply).
		expect(run.controlSeq).toBe(1);
		expect(run.control).toHaveLength(1);
		expect(run.control[0]).toMatchObject({ seq: 1, action: 'pause', ackedAt: null });
		// The runner's long-poll is never handed a local control.
		expect(await runnerControl(DEVICE, 'r1', 1, 0)).toBeNull();
		// Movement Log rows show them as notes.
		expect(M.RobotArmMove.get('sp-r1-2')).toMatchObject({ device: 'link', kind: 'step_runner_note', line: 'Note  Local Control: resume' });

		// The same batch again, and a re-applied one (appliedThroughSeq reset, a concurrent upload): no second row.
		await runnerEvents(DEVICE, 'r1', batch as any);
		await M.StepProgramRun.updateOne({ _id: 'r1' }, { $set: { appliedThroughSeq: 0 } });
		await runnerEvents(DEVICE, 'r1', batch as any);
		expect(audits()).toHaveLength(3);
		expect(M.StepProgramRun.get('r1')!.localControls).toHaveLength(2);
	});

	it('a heartbeat localControlSeq never acks a BIMS control', async () => {
		seedRun({ status: 'running', stateSeq: 1 });
		await controlStepRun(USER, 'r1', 'pause');
		await controlStepRun(USER, 'r1', 'stop').catch(() => null);
		await runnerHeartbeat(DEVICE, { deviceId: DEVICE, state: 'running', runId: 'r1', armLink: { up: true }, run: { runId: 'r1', state: 'running', reason: null, controlSeq: 0, localControlSeq: 5, seq: 2, current: { ot2: null, arm: null }, carts: [], tips: null } });
		expect(M.StepProgramRun.get('r1')!.control.every((c: any) => c.ackedAt === null)).toBe(true);
		expect((await getStepRun('r1'))!.control).toMatchObject({ acked: false });
	});

	it('a late journal (run ended in BIMS) still records its local controls', async () => {
		seedRun({ status: 'failed', error: 'Recover', finalizedAt: new Date() });
		await runnerEvents(DEVICE, 'r1', [local(1, 1, 'abort', { username: 'alejandro' }, 'paused')] as any);
		expect(audits()).toHaveLength(1);
		expect(audits()[0]).toMatchObject({ changedBy: 'alejandro', newData: { action: 'abort', localSeq: 1, source: 'local', status: 'paused' } });
		expect(M.StepProgramRun.get('r1')!.status).toBe('failed');
	});
});
