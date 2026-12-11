/**
 * Floor Write API Wave 2 call sites (2026-12-11): on the floor, with a logged-in
 * user behind it, each log writer calls floorApi(logs.*, ..., { queue: true });
 * off the floor (Vercel) it writes the model exactly as before; on the floor
 * with no session (a Pi's own POST) it also writes as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const envBox = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => envBox);

const m = vi.hoisted(() => {
	const model = () => ({ create: vi.fn(async (d: any) => ({ _id: d?._id ?? 'auto-id', ...d })), insertMany: vi.fn(async () => []), updateOne: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ modifiedCount: 3 })), find: vi.fn() });
	return {
		floorApi: vi.fn(async (..._a: any[]) => ({ ok: true, result: { rows: 1, inserted: 1 } }) as any),
		RobotArmMove: model(),
		RobotArmChange: model(),
		AuditLog: model(),
		RobotArmChuteScan: model(),
		Ot2MoveSync: model(),
		DeviceEvent: model()
	};
});
vi.mock('./api-client', () => ({ floorApi: m.floorApi }));
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmMove: m.RobotArmMove,
	RobotArmChange: m.RobotArmChange,
	AuditLog: m.AuditLog,
	RobotArmChuteScan: m.RobotArmChuteScan,
	Ot2MoveSync: m.Ot2MoveSync,
	DeviceEvent: m.DeviceEvent,
	OpentronProtocol: {},
	OpentronsRobot: {}
}));
vi.mock('$lib/server/robot-arm-set', () => ({ setStamp: async () => ({ setId: 'set1' }), stampMoveRows: async (r: unknown[]) => r }));

import { withArmActor, writeArmMoveRow, floorArmAudit } from '$lib/server/robot-arm-move-log';
import { logArmChange } from '$lib/server/robot-arm-change-log';
import { closeChuteWarning, recordChuteScans } from '$lib/server/robot-arm-chute-scan';
import { insertOt2Docs } from '$lib/server/ot2-move-log';
import { batchesOf, fitRow, floorAppendMoves, floorDeviceEvent, floorLog, MAX_BATCH_JSON } from './log-writer';

const FLOOR = { BIMS_ROLE: 'floor', FLOOR_MONGODB_URI: 'mongodb://127.0.0.1:27017/?replicaSet=floor' };
const SID = 'c'.repeat(64);
const USER = { _id: 'u1', username: 'alice' };
const asUser = <T>(fn: () => Promise<T>, sessionId: string | null = SID) => withArmActor({ user: USER, from: '/manufacturing/cart-mfg/robot-arm/run', sessionId }, fn);

function setEnv(e: Record<string, string>) {
	for (const k of Object.keys(envBox.env)) delete envBox.env[k];
	Object.assign(envBox.env, e);
}

beforeEach(() => {
	vi.clearAllMocks();
	setEnv({});
});

const calls = () => m.floorApi.mock.calls.map((c) => ({ permission: c[0], req: c[1], opts: c[2] }));

describe('floorLog', () => {
	it('off the floor: null, nothing sent', async () => {
		expect(await asUser(() => floorLog('logs.appendAudit', { data: {} }))).toBeNull();
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('on the floor with no session behind it: null (the caller writes as today)', async () => {
		setEnv(FLOOR);
		expect(await floorLog('logs.appendAudit', { data: {} })).toBeNull();
		expect(await asUser(() => floorLog('logs.appendAudit', { data: {} }), null)).toBeNull();
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('on the floor with a session: floorApi as that user, queued offline', async () => {
		setEnv(FLOOR);
		const r = await asUser(() => floorLog('logs.appendAudit', { data: { tableName: 't_x', action: 'a' } }));
		expect(r).toMatchObject({ ok: true });
		expect(calls()[0]).toEqual({ permission: 'logs.appendAudit', req: { data: { tableName: 't_x', action: 'a' } }, opts: { actor: { sessionId: SID, userId: 'u1', username: 'alice' }, queue: true } });
	});

	it('never throws when the API call does', async () => {
		setEnv(FLOOR);
		m.floorApi.mockRejectedValueOnce(new Error('boom'));
		expect(await asUser(() => floorLog('logs.appendAudit', { data: {} }))).toMatchObject({ ok: false });
	});
});

describe('Movement Log rows', () => {
	it('off the floor: RobotArmMove.create with the row as given', async () => {
		const doc = { _id: 'm1', at: new Date(), kind: 'move', line: 'x', ok: true };
		expect(await asUser(() => writeArmMoveRow(doc))).toEqual({ _id: 'm1' });
		expect(m.RobotArmMove.create).toHaveBeenCalledWith(doc);
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('on the floor: logs.appendMove with a fixed id and ISO dates, no Atlas write', async () => {
		setEnv(FLOOR);
		const r = await asUser(() => writeArmMoveRow({ at: new Date('2026-12-11T15:00:00Z'), kind: 'move', line: 'x', ok: true, frames: undefined }));
		expect(m.RobotArmMove.create).not.toHaveBeenCalled();
		const c = calls()[0];
		expect(c.permission).toBe('logs.appendMove');
		expect(c.opts.queue).toBe(true);
		expect(c.req.data.rows[0]).toEqual({ _id: r._id, at: '2026-12-11T15:00:00.000Z', kind: 'move', line: 'x', ok: true });
	});

	it('on the floor with no session: written as today', async () => {
		setEnv(FLOOR);
		await writeArmMoveRow({ _id: 'pi-row', kind: 'chute_scan', line: 'x', ok: true });
		expect(m.RobotArmMove.create).toHaveBeenCalled();
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('batches by 200 rows and by size; a row too big drops its heavy telemetry first', async () => {
		setEnv(FLOOR);
		const rows = Array.from({ length: 450 }, (_, i) => ({ _id: `r${i}`, at: new Date(), kind: 'aspirate', line: 'x', ok: true }));
		expect(await asUser(() => floorAppendMoves(rows))).toBe(450);
		expect(calls().map((c) => c.req.data.rows.length)).toEqual([200, 200, 50]);
		const big = { _id: 'p1', kind: 'play', line: 'x', ok: true, frames: { t: 'x'.repeat(MAX_BATCH_JSON) }, frameCount: 9 };
		expect(fitRow(big)).toEqual({ _id: 'p1', kind: 'play', line: 'x', ok: true, frameCount: 9 });
		expect(batchesOf([{ a: 'x'.repeat(40_000) }, { a: 'y'.repeat(40_000) }]).length).toBe(2);
	});
});

describe('Change Log rows', () => {
	const change = { page: 'teach' as const, hardware: 'conveyor' as const, key: 'conveyor.default_ms', oldValue: 100, newValue: 200, unit: 'ms', source: 'ui' as const };

	it('off the floor: RobotArmChange.create', async () => {
		m.RobotArmChange.create.mockResolvedValueOnce({ _id: 'c-auto' } as any);
		expect(await logArmChange(USER, change)).toBe('c-auto');
		expect(m.RobotArmChange.create).toHaveBeenCalledTimes(1);
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('on the floor: logs.appendChange with its own id, nothing written to Atlas', async () => {
		setEnv(FLOOR);
		const id = await asUser(() => logArmChange(USER, change, { id: 'armchg-1' }));
		expect(id).toBe('armchg-1');
		expect(m.RobotArmChange.create).not.toHaveBeenCalled();
		const c = calls()[0];
		expect(c.permission).toBe('logs.appendChange');
		expect(c.opts.queue).toBe(true);
		expect(c.req.data).toMatchObject({ _id: 'armchg-1', setId: 'set1', key: 'conveyor.default_ms', newValue: 200, changedBy: USER });
		expect(typeof c.req.data.at).toBe('string');
	});
});

describe('robot control audit rows', () => {
	const row = { _id: 'a1', tableName: 'robot_arm_servos', recordId: 'follower', action: 'robot_arm.torque.on', newData: { enable: true }, changedBy: 'alice' };

	it('off the floor: false, nothing sent (the caller writes AuditLog as before)', async () => {
		expect(await asUser(() => floorArmAudit(row))).toBe(false);
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('on the floor with no session: false (written as before)', async () => {
		setEnv(FLOOR);
		expect(await asUser(() => floorArmAudit(row), null)).toBe(false);
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('on the floor: logs.appendAudit, old data beside the new; true so the caller writes nothing', async () => {
		setEnv(FLOOR);
		expect(await asUser(() => floorArmAudit({ ...row, oldData: { enable: false } }))).toBe(true);
		expect(calls()[0]).toMatchObject({
			permission: 'logs.appendAudit',
			req: { data: { tableName: 'robot_arm_servos', recordId: 'follower', action: 'robot_arm.torque.on', details: { enable: true, oldData: { enable: false } } } },
			opts: { queue: true }
		});
	});
});

describe('device events', () => {
	it('on the floor: logs.appendDeviceEvent with an id and createdAt made once', async () => {
		setEnv(FLOOR);
		await asUser(() => floorDeviceEvent({ deviceId: 'robot-arm-pi', eventType: 'robot_arm.thermal', success: false, eventData: { level: 'hot' } }));
		const c = calls()[0];
		expect(c.permission).toBe('logs.appendDeviceEvent');
		expect(c.req.data).toMatchObject({ deviceId: 'robot-arm-pi', eventType: 'robot_arm.thermal' });
		expect(typeof c.req.data._id).toBe('string');
		expect(typeof c.req.data.createdAt).toBe('string');
	});

	it('off the floor: null (the page writes DeviceEvent as before)', async () => {
		expect(await asUser(() => floorDeviceEvent({ deviceId: 'd', eventType: 'robot_arm.thermal' }))).toBeNull();
	});
});

describe('chute scans', () => {
	it('Close off the floor: one updateMany and its audit row, as before', async () => {
		const n = await asUser(() => closeChuteWarning(USER, new Date('2026-12-11T15:00:00Z')));
		expect(n).toBe(3);
		expect(m.RobotArmChuteScan.updateMany).toHaveBeenCalledTimes(1);
		expect(m.AuditLog.create).toHaveBeenCalledTimes(1);
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('Close on the floor: one closeChuteWarning per failed scan by id, then the audit row; no Atlas write', async () => {
		setEnv(FLOOR);
		m.RobotArmChuteScan.find.mockReturnValueOnce({ select: () => ({ limit: () => ({ lean: async () => [{ _id: 's1' }, { _id: 's2' }] }) }) });
		const n = await asUser(() => closeChuteWarning(USER, new Date('2026-12-11T15:00:00Z')));
		expect(n).toBe(2);
		expect(m.RobotArmChuteScan.updateMany).not.toHaveBeenCalled();
		expect(m.AuditLog.create).not.toHaveBeenCalled();
		expect(calls().map((c) => [c.permission, c.req.target?.id ?? null, c.opts.queue])).toEqual([
			['logs.closeChuteWarning', 's1', true],
			['logs.closeChuteWarning', 's2', true],
			['logs.appendAudit', null, true]
		]);
	});

	it("the Pi's own POST on the floor has no session: written as today", async () => {
		setEnv(FLOOR);
		m.RobotArmChuteScan.find.mockReset();
		(m.RobotArmChuteScan as any).exists = vi.fn(async () => null);
		const r = await recordChuteScans('arm-pi', [{ at: new Date(), ok: true, code: 'x', label: true, error: null, elapsedMs: 1, delayMs: 0, solenoid: null, pin: null } as any]);
		expect(r.written).toBe(1);
		expect(m.RobotArmChuteScan.create).toHaveBeenCalledTimes(1);
		expect(m.floorApi).not.toHaveBeenCalled();
	});
});

describe('OT-2 rows (insertOt2Docs: page-load read, GPIO and video syncs)', () => {
	const docs = [{ _id: 'ot2-run1-0', device: 'ot2', at: new Date(), kind: 'aspirate', line: 'x', ok: true }];

	it('off the floor: insertMany as before', async () => {
		expect(await asUser(() => insertOt2Docs(docs))).toBe(1);
		expect(m.RobotArmMove.insertMany).toHaveBeenCalledTimes(1);
		expect(m.floorApi).not.toHaveBeenCalled();
	});

	it('on the floor: logs.appendMove with each row id kept', async () => {
		setEnv(FLOOR);
		expect(await asUser(() => insertOt2Docs(docs))).toBe(1);
		expect(m.RobotArmMove.insertMany).not.toHaveBeenCalled();
		expect(calls()[0]).toMatchObject({ permission: 'logs.appendMove', req: { data: { rows: [{ _id: 'ot2-run1-0' }] } }, opts: { queue: true } });
	});
});
