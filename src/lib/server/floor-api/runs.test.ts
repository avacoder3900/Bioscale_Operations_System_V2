/**
 * Floor Write API Wave 2, group 'runs' (2026-12-11): each permission runs the
 * cloud's own step-program code with the API writer, so every write is a helper
 * call on one record by _id (history kept on each edit), the acting user's BIMS
 * permissions are checked, a run's end touches only that run's own records, and
 * on the floor the cloud's end effects and reaper write nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
	floor: false,
	settings: { robotId: 'robot-b14', scanPresenceOnly: false, skipTipCalError: false, cartPosition: 1, waxSourceLot: null as string | null, fillKind: 'wax' },
	perms: ['manufacturing:write', 'waxFilling:write'] as string[]
}));

vi.mock('$lib/server/db', async () => {
	const { FakeModel } = await import('../step-program/__tests__/fake-db');
	/** fake-db's model, plus the slice the floor API helpers read (collection name, schema, returnDocument). */
	class ApiFake extends FakeModel {
		collection: { collectionName: string };
		schema = { path: () => ({}), pathType: () => 'real' };
		constructor(name: string) {
			super(name);
			this.collection = { collectionName: name };
		}
		findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>, opts: { new?: boolean; returnDocument?: string } = {}) {
			return super.findOneAndUpdate(filter, update, { new: opts.new ?? opts.returnDocument === 'after' });
		}
	}
	const names = ['StepProgram', 'StepProgramRun', 'StepProgramRunner', 'ArmWaxFillSettings', 'WaxFillingRun', 'ReagentBatchRecord', 'OpentronsRobot', 'RobotArmMotion', 'AuditLog', 'User', 'CartridgeRecord', 'FloorRequest', 'History'];
	let n = 0;
	return { connectDB: async () => {}, generateId: () => `id${++n}`, ...Object.fromEntries(names.map((x) => [x, new ApiFake(x)])) };
});
vi.mock('$lib/server/floor/config', () => ({ floorEnabled: () => h.floor, floorRunsEnabled: () => false }));
vi.mock('$lib/server/arm-wax-fill', () => ({ getSettings: async () => ({ ...h.settings }), stageTipProfile: () => 'wax' }));
vi.mock('$lib/server/robot-arm-set', () => ({ setForRobot: async () => null, setKeysFor: async () => ({ leaseId: 'arm', settingsId: 'default' }) }));
vi.mock('$lib/server/opentrons/proxy', () => ({
	getRobot: async (id: string) => (id === 'robot-b14' ? { _id: 'robot-b14', name: 'OT-2 B14' } : null),
	bridgeDeviceIdForRobot: () => 'ot2-b14-bridge'
}));
vi.mock('$lib/server/manufacturing/resource-locks', () => ({ findRobotConflict: async () => null }));
vi.mock('$lib/server/manufacturing/wax-lots', () => ({ waxLotProblem: async () => null }));
vi.mock('$lib/server/opentrons/tip-cursor', async (orig) => ({
	...((await orig()) as object),
	nextStudioTipWell: async () => ({ well: 'F1', index: 5, source: 'run', at: null })
}));
vi.mock('$lib/server/step-program/preview', async () => {
	const { tinyProgram } = await import('../step-program/__tests__/program-fixture');
	const { stampOf } = await import('../step-program/common');
	return {
		compileWithoutSaving: async () => {
			const program = tinyProgram();
			const programJson = JSON.stringify(program);
			return { program, programJson, stamp: stampOf(programJson), check: { ok: true, errors: [], warnings: [] } };
		}
	};
});
vi.mock('$lib/server/services/robot-link/resolve-robot', () => ({ robotIdForDevice: async () => null }));

import * as db from '$lib/server/db';
import type { FakeModel } from '../step-program/__tests__/fake-db';
import { createHelpers } from './helpers';
import type { FloorPermission } from './define';
import { runs, startRun, controlRun, recoverRun, finishRun, nextTip } from './permissions/runs';
import { getPermission } from './registry';
import { ensureFinalized, reapStaleQueued, CARTS_NEED_THE_CLOUD } from '../step-program/runs';

const M = db as unknown as Record<string, FakeModel & { calls: { op: string; args: any[] }[] }>;
const NOW = new Date('2026-12-11T15:00:00Z');
const OLD = new Date('2026-12-11T14:00:00Z');
const MODELS = ['StepProgram', 'StepProgramRun', 'WaxFillingRun', 'ReagentBatchRecord', 'OpentronsRobot', 'RobotArmMotion', 'CartridgeRecord'];

async function run(p: FloorPermission, raw: unknown, o: { target?: string; requestId?: string } = {}) {
	const parsed = p.schema.safeParse(raw);
	if (!parsed.success) throw new Error(`invalid: ${parsed.error.issues.map((i) => i.path.join('.') || i.code).join(', ')}`);
	const requestId = o.requestId ?? 'req-0000000001';
	const actor = { verified: true as const, userId: 'u1', username: 'alice' };
	const helpers = createHelpers({ session: null, device: 'imac', actor, requestId, permission: p.name, operators: p.operators, now: NOW, AuditLog: M.AuditLog as any, History: M.History as any });
	return p.handler({ device: { id: 'imac', name: 'Lab iMac' }, actor, target: o.target ? { id: o.target } : null, data: parsed.data, requestId, permission: p.name, now: NOW, helpers }) as Promise<any>;
}

async function status(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return 'ok';
	} catch (e) {
		const s = (e as { status?: number }).status;
		return `${s ?? 'error'} ${(e as Error).message}`;
	}
}

/** Every write any run model got: only helper calls, one record by its _id. */
function writes() {
	return MODELS.flatMap((name) => M[name].calls.filter((c) => c.op !== 'findOne' && c.op !== 'findById' && c.op !== 'find').map((c) => ({ name, ...c })));
}

const runRow = (over: Record<string, unknown> = {}) => ({
	_id: 'run1',
	programId: 'p1',
	programName: 'Tiny',
	programJson: '{}',
	stamp: 's',
	robot: { _id: 'robot-b14', name: 'OT-2 B14', slot: 'b14' },
	deviceId: 'ot2-b14-steprunner',
	status: 'running',
	fluid: 'wax',
	carts: 2,
	control: [],
	controlSeq: 0,
	cartOutcomes: [{ cart: 1 }, { cart: 2 }],
	current: { ot2: null, arm: null },
	links: { arm: null, bims: null },
	waxRunId: 'wax1',
	reagentRunId: null,
	startedBy: { _id: 'u1', username: 'alice' },
	startedAt: OLD,
	finalizedAt: null,
	floorHeld: null,
	...over
});
const waxRow = (over: Record<string, unknown> = {}) => ({ _id: 'wax1', robot: { _id: 'robot-b14' }, status: 'Loading', cartridgeIds: [], armWaxFill: { oneRunPerLoop: true, stepProgramRunId: 'run1', experimental: true }, ...over });

beforeEach(() => {
	for (const m of Object.values(M)) if (m && typeof (m as FakeModel).reset === 'function') (m as FakeModel).reset();
	h.floor = false;
	h.settings = { robotId: 'robot-b14', scanPresenceOnly: false, skipTipCalError: false, cartPosition: 1, waxSourceLot: null, fillKind: 'wax' };
	h.perms = ['manufacturing:write', 'waxFilling:write'];
	M.User.reset([{ _id: 'u1', username: 'alice', isActive: true, roles: [{ roleId: 'r', roleName: 'Operator', permissions: h.perms }] }]);
	M.StepProgramRunner.reset([{ _id: 'ot2-b14-steprunner', robotId: 'robot-b14', lastSeenAt: new Date(), version: 'r1' }]);
	M.ArmWaxFillSettings.reset([{ _id: 'default' }]);
	M.OpentronsRobot.reset([{ _id: 'robot-b14', name: 'OT-2 B14' }]);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('runs group', () => {
	it('is registered, none queueable, strict', () => {
		expect(runs.map((p) => p.name).sort()).toEqual(['runs.controlRun', 'runs.finishRun', 'runs.nextTip', 'runs.recoverRun', 'runs.startRun']);
		for (const p of runs) {
			expect(getPermission(p.name)).toBe(p);
			expect(p.queueable).toBe(false);
			expect(p.schema.safeParse({ extra: 1 }).success).toBe(false);
		}
		expect(startRun.schema.safeParse({ robotId: 'robot-b14', carts: 25, tiprackRefilled: false }).success).toBe(false);
		expect(startRun.schema.safeParse({ robotId: { $ne: null }, carts: 1, tiprackRefilled: false }).success).toBe(false);
		expect(controlRun.schema.safeParse({ action: 'abort' }).success).toBe(false);
		expect(nextTip.schema.safeParse({ robotId: 'robot-b14', well: 'I1' }).success).toBe(false);
		expect(recoverRun.schema.safeParse({ robotId: 'robot-b14', what: 'everything' }).success).toBe(false);
	});
});

describe('runs.startRun', () => {
	it('starts through the cloud code with every write a helper call by _id', async () => {
		const r = await run(startRun, { robotId: 'robot-b14', carts: 2, tiprackRefilled: false });
		expect(r.stepRun).toMatchObject({ status: 'queued', fluid: 'wax', carts: 2, robot: { _id: 'robot-b14' } });
		const step = M.StepProgramRun.all();
		expect(step).toHaveLength(1);
		const wax = M.WaxFillingRun.get(step[0].waxRunId)!;
		expect(wax.armWaxFill).toMatchObject({ stepProgramRunId: step[0]._id, experimental: true, oneRunPerLoop: true });
		expect(M.StepProgram.all()).toHaveLength(1);
		expect(M.RobotArmMotion.get('arm')).toMatchObject({ owner: `step-program:${step[0]._id}`, label: 'Step Program Run', username: 'alice' });
		for (const w of writes()) {
			expect(['create', 'findOneAndUpdate']).toContain(w.op);
			if (w.op === 'findOneAndUpdate') expect(Object.keys(w.args[0] as object)).toEqual(['_id']);
		}
		expect(M.AuditLog.all().map((a) => a.action)).toEqual(expect.arrayContaining(['step_program.compile', 'step_program.wax_run_create', 'step_program.run_start']));
	});

	it('checks the acting user, an active run and the arm lease', async () => {
		M.User.reset([{ _id: 'u1', username: 'alice', roles: [{ roleId: 'r', roleName: 'Operator', permissions: ['manufacturing:write'] }] }]);
		expect(await status(run(startRun, { robotId: 'robot-b14', carts: 1, tiprackRefilled: false }))).toBe('403 Permission Denied: Requires waxFilling:write');
		M.User.reset([{ _id: 'u1', username: 'alice', roles: [{ roleId: 'r', roleName: 'Operator', permissions: h.perms }] }]);
		M.RobotArmMotion.reset([{ _id: 'arm', owner: 'return:x', label: 'Return Home', username: 'sam', until: new Date(Date.now() + 60_000) }]);
		expect(await status(run(startRun, { robotId: 'robot-b14', carts: 1, tiprackRefilled: false }))).toBe('409 Arm Busy: Return Home');
		M.RobotArmMotion.reset();
		M.StepProgramRun.reset([runRow()]);
		expect(await status(run(startRun, { robotId: 'robot-b14', carts: 1, tiprackRefilled: false }))).toBe('409 Step Program Run Active');
	});
});

describe('runs.controlRun', () => {
	it('pushes the control on that run by id, keeping the prior value in history', async () => {
		M.StepProgramRun.reset([runRow()]);
		const r = await run(controlRun, { action: 'pause' }, { target: 'run1' });
		expect(r.stepRun.control).toEqual({ seq: 1, action: 'pause', acked: false });
		expect(M.StepProgramRun.get('run1')!.controlSeq).toBe(1);
		const hist = M.History.all();
		expect(hist).toHaveLength(1);
		expect(hist[0]).toMatchObject({ collection: 'StepProgramRun', docId: 'run1', op: 'update', before: { controlSeq: 0 }, after: { controlSeq: 1 } });
		expect(await status(run(controlRun, { action: 'pause' }, { target: 'run1' }))).toBe('409 Pause Already Sent');
	});

	it('refuses a run the floor holds, and Resume without waxFilling:write', async () => {
		M.StepProgramRun.reset([runRow({ floorHeld: { owner: 'floor:imac', floorId: 'imac', epoch: 1 } })]);
		expect(await status(run(controlRun, { action: 'stop' }, { target: 'run1' }))).toBe('409 Held By The Floor');
		M.User.reset([{ _id: 'u1', username: 'alice', roles: [{ roleId: 'r', roleName: 'Operator', permissions: ['manufacturing:write'] }] }]);
		expect(await status(run(controlRun, { action: 'resume' }, { target: 'run1' }))).toBe('403 Permission Denied: Requires waxFilling:write');
	});
});

describe('runs.recoverRun', () => {
	it("ends the robot's active runs and closes their wax runs, carts left as they are", async () => {
		M.StepProgramRun.reset([runRow()]);
		M.WaxFillingRun.reset([waxRow({ cartridgeIds: ['c1'] })]);
		const r = await run(recoverRun, { robotId: 'robot-b14', what: 'stepRuns' });
		expect(r.stepRun).toMatchObject({ status: 'failed', error: 'Recover' });
		const after = M.StepProgramRun.get('run1')!;
		expect(after).toMatchObject({ leaveCarts: true, finalizedAt: NOW });
		expect(after.control.at(-1)).toMatchObject({ action: 'abort' });
		expect(M.WaxFillingRun.get('wax1')).toMatchObject({ status: 'aborted', abortReason: 'Recover' });
		expect(M.CartridgeRecord.calls).toEqual([]);
	});

	it("the force reset's records: only that robot's open records, each by id", async () => {
		M.WaxFillingRun.reset([waxRow(), waxRow({ _id: 'wax2', robot: { _id: 'robot-r04' } }), waxRow({ _id: 'wax3', status: 'completed' })]);
		M.ReagentBatchRecord.reset([{ _id: 'rb1', robot: { _id: 'robot-b14' }, status: 'Running' }]);
		const r = await run(recoverRun, { robotId: 'robot-b14', what: 'runRecords' });
		expect(r).toEqual({ abortedWaxRuns: 1, cancelledReagentRuns: 1 });
		expect(M.WaxFillingRun.get('wax1')!.status).toBe('aborted');
		expect(M.WaxFillingRun.get('wax2')!.status).toBe('Loading');
		expect(M.WaxFillingRun.get('wax3')!.status).toBe('completed');
		expect(M.ReagentBatchRecord.get('rb1')!.status).toBe('Cancelled');
		expect(M.History.all().map((x) => x.docId).sort()).toEqual(['rb1', 'wax1']);
	});
});

describe('runs.finishRun', () => {
	it('fails a stale queued run as the reaper does and closes its wax run', async () => {
		M.StepProgramRun.reset([runRow({ status: 'queued', startedAt: OLD, assignedAt: null })]);
		M.WaxFillingRun.reset([waxRow()]);
		M.RobotArmMotion.reset([{ _id: 'arm', owner: 'step-program:run1', label: 'Step Program Run', until: new Date(NOW.getTime() + 60_000) }]);
		const r = await run(finishRun, {}, { target: 'run1' });
		expect(r).toEqual({ ended: true, status: 'failed', finalized: true });
		expect(M.StepProgramRun.get('run1')).toMatchObject({ status: 'failed', error: 'Runner Did Not Take The Run' });
		expect(M.WaxFillingRun.get('wax1')!.status).toBe('aborted');
		expect(M.RobotArmMotion.get('arm')!.until).toEqual(NOW);
		// A second call changes nothing.
		const before = writes().length;
		expect(await run(finishRun, {}, { target: 'run1', requestId: 'req-0000000002' })).toMatchObject({ ended: false, finalized: false, reason: 'Already Finalized' });
		expect(writes().length).toBe(before);
	});

	it("touches only the run's own records: carts are left for the cloud, a foreign wax run is refused", async () => {
		M.StepProgramRun.reset([runRow({ status: 'stopped', cartOutcomes: [{ cart: 1, barcode: 'c1', outcome: 'filled' }] })]);
		M.WaxFillingRun.reset([waxRow({ cartridgeIds: ['c1', 'c2'] }), waxRow({ _id: 'wax9', armWaxFill: { stepProgramRunId: 'other' } })]);
		M.CartridgeRecord.reset([{ _id: 'c1', status: 'wax_filling', waxFilling: { runId: 'wax1' } }]);
		expect(await run(finishRun, {}, { target: 'run1' })).toMatchObject({ finalized: false, reason: CARTS_NEED_THE_CLOUD });
		expect(M.StepProgramRun.get('run1')!.finalizedAt).toBeNull();
		expect(M.WaxFillingRun.get('wax1')!.status).toBe('Loading');
		expect(M.CartridgeRecord.calls).toEqual([]);
		M.StepProgramRun.reset([runRow({ status: 'stopped', waxRunId: 'wax9' })]);
		expect(await status(run(finishRun, {}, { target: 'run1' }))).toMatch(/not run run1's/);
		expect(M.WaxFillingRun.get('wax9')!.status).toBe('Loading');
	});
});

describe('runs.nextTip', () => {
	it("sets the robot's tip by id with history", async () => {
		expect(await run(nextTip, { robotId: 'robot-b14', well: 'B3' })).toEqual({ well: 'B3', index: 17, robotName: 'OT-2 B14' });
		expect(M.OpentronsRobot.get('robot-b14')!.studioTip.wax).toMatchObject({ index: 17, manual: true, setBy: 'alice' });
		expect(M.History.all()[0]).toMatchObject({ collection: 'OpentronsRobot', docId: 'robot-b14' });
		expect(await status(run(nextTip, { robotId: 'robot-x', well: 'B3' }))).toBe('404 Robot Not Found');
	});
});

describe('on the floor the cloud end effects write nothing', () => {
	it('ensureFinalized and reapStaleQueued are no-ops', async () => {
		h.floor = true;
		M.StepProgramRun.reset([runRow({ status: 'queued', startedAt: OLD }), runRow({ _id: 'run2', status: 'completed' })]);
		expect(await reapStaleQueued({ 'robot._id': 'robot-b14' })).toBe(0);
		await ensureFinalized('run2');
		expect(writes()).toEqual([]);
		expect(M.StepProgramRun.get('run1')!.status).toBe('queued');
	});
});
