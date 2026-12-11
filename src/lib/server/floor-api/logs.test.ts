/**
 * Floor Write API Wave 2, group 'logs' (2026-12-11): strict schemas, append-only
 * inserts with fixed ids (a resend inserts nothing twice), the 200-row batch
 * limit, and the two by-id edits keeping their history.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FakeModel } from './__tests__/fake-model';
import { createHelpers } from './helpers';
import type { FloorPermission } from './define';

const { fakes, fake } = vi.hoisted(() => {
	const fakes: Record<string, any> = {};
	const fake = (key: string, name: string) => async () => {
		const { FakeModel } = await import('./__tests__/fake-model');
		const m = new FakeModel(name) as any;
		m.exists = async (filter: Record<string, unknown>) => [...m.docs.values()].some((d: any) => Object.entries(filter).every(([k, v]) => d[k] === v));
		fakes[key] = m;
		return m;
	};
	return { fakes, fake };
});
vi.mock('../db/models/audit-log', async () => ({ AuditLog: await fake('audit', 'audit_log')() }));
vi.mock('../db/models/robot-arm-move', async () => ({ RobotArmMove: await fake('move', 'robot_arm_moves')() }));
vi.mock('../db/models/robot-arm-change', async () => ({ RobotArmChange: await fake('change', 'robot_arm_changes')() }));
vi.mock('../db/models/device-event', async () => ({ DeviceEvent: await fake('event', 'device_events')() }));
vi.mock('../db/models/robot-arm-chute-scan', async () => ({ RobotArmChuteScan: await fake('chute', 'robot_arm_chute_scans')() }));
vi.mock('../db/models/ot2-move-sync', async () => ({ Ot2MoveSync: await fake('sync', 'ot2_move_syncs')() }));
vi.mock('../db/models/robot-link-sample', async () => ({ RobotLinkSample: await fake('link', 'robot_link_samples')() }));

import { appendMove, appendChange, appendDeviceEvent, appendChuteScan, closeChuteWarning, appendOt2Sync, appendLinkSamples, logs, MAX_BATCH_ROWS } from './permissions/logs';
import { getPermission } from './registry';

const NOW = new Date('2026-12-11T15:00:00Z');
const AT = '2026-12-11T14:59:00.000Z';
let History: FakeModel;

beforeEach(() => {
	for (const m of Object.values(fakes)) m.docs.clear();
	History = new FakeModel('floor_api_history');
});

async function run(p: FloorPermission, raw: unknown, o: { target?: string; requestId?: string } = {}) {
	const parsed = p.schema.safeParse(raw);
	if (!parsed.success) throw new Error(`invalid: ${parsed.error.issues.map((i) => i.path.join('.') || i.code).join(', ')}`);
	const requestId = o.requestId ?? 'req-0000000001';
	const actor = { verified: true as const, userId: 'u1', username: 'alice' };
	const helpers = createHelpers({ session: null, device: 'imac', actor, requestId, permission: p.name, operators: p.operators, now: NOW, AuditLog: fakes.audit, History });
	return p.handler({ device: { id: 'imac', name: 'Lab iMac' }, actor, target: o.target ? { id: o.target } : null, data: parsed.data, requestId, permission: p.name, now: NOW, helpers }) as Promise<any>;
}

const move = (id: string, extra: Record<string, unknown> = {}) => ({ _id: id, device: 'arm', at: AT, kind: 'move', servo: 1, goal: 2048, line: 'Servo 1 → 2048', ok: true, movedBy: { _id: 'u1', username: 'alice' }, ...extra });

describe('logs group', () => {
	it('is registered, every one queueable, in the logs group', () => {
		for (const p of logs) {
			expect(getPermission(p.name)).toBe(p);
			expect(p.queueable).toBe(true);
			expect(p.group).toBe('logs');
		}
		expect(logs.map((p) => p.name).sort()).toEqual(
			['logs.appendAudit', 'logs.appendChange', 'logs.appendChuteScan', 'logs.appendDeviceEvent', 'logs.appendLinkSamples', 'logs.appendMove', 'logs.appendOt2Sync', 'logs.closeChuteWarning'].sort()
		);
	});
});

describe('logs.appendMove', () => {
	it('inserts each row with its own id, dates restored, and a resend inserts nothing', async () => {
		const r1 = await run(appendMove, { rows: [move('m1'), move('m2', { endAt: AT, device: 'ot2', robot: { _id: 'r1', name: 'B07' } })] });
		expect(r1).toEqual({ rows: 2, inserted: 2 });
		expect(fakes.move.docs.get('m1').at).toBe(AT);
		const r2 = await run(appendMove, { rows: [move('m1'), move('m2')] }, { requestId: 'req-0000000002' });
		expect(r2).toEqual({ rows: 2, inserted: 0 });
		expect(fakes.move.docs.size).toBe(2);
		// Insert-only: nothing was ever updated.
		expect(fakes.move.ops).not.toContain('findOneAndUpdate');
	});

	it('takes up to 200 rows and refuses 201', () => {
		const rows = (n: number) => Array.from({ length: n }, (_, i) => move(`m${i}`));
		expect(MAX_BATCH_ROWS).toBe(200);
		expect(appendMove.schema.safeParse({ rows: rows(200) }).success).toBe(true);
		expect(appendMove.schema.safeParse({ rows: rows(201) }).success).toBe(false);
		expect(appendMove.schema.safeParse({ rows: [] }).success).toBe(false);
	});

	it('refuses unknown keys, nested unknown keys, bad ids and non-ISO dates', () => {
		const bad = [
			{ rows: [move('m1')], extra: 1 },
			{ rows: [move('m1', { surprise: true })] },
			{ rows: [move('m1', { movedBy: { _id: 'u1', username: 'a', role: 'admin' } })] },
			{ rows: [move('m1', { robot: { _id: 'r1', name: 'B07', ip: '1.2.3.4' } })] },
			{ rows: [move('{"$gt":""}')] },
			{ rows: [move('m1', { _id: { $ne: null } })] },
			{ rows: [move('m1', { at: 'yesterday' })] },
			{ rows: [{ ...move('m1'), _id: undefined }] }
		];
		for (const b of bad) expect(appendMove.schema.safeParse(b).success).toBe(false);
	});

	it('refuses the same id twice in one batch', async () => {
		await expect(run(appendMove, { rows: [move('m1'), move('m1')] })).rejects.toThrow('Duplicate Row Id');
	});
});

describe('logs.appendChange', () => {
	const change = (extra: Record<string, unknown> = {}) => ({ _id: 'c1', at: AT, page: 'teach', hardware: 'conveyor', key: 'conveyor.default_ms', oldValue: 100, newValue: 200, unit: 'ms', source: 'ui', line: 'Conveyor Default 100 → 200 ms', changedBy: { _id: 'u1', username: 'alice' }, ...extra });

	it('inserts once by its fixed id', async () => {
		expect(await run(appendChange, change())).toEqual({ id: 'c1', inserted: true });
		expect(await run(appendChange, change(), { requestId: 'req-0000000002' })).toEqual({ id: 'c1', inserted: false });
		expect(fakes.change.docs.size).toBe(1);
	});

	it('checks the labels and refuses unknown keys', () => {
		expect(appendChange.schema.safeParse(change({ page: 'nowhere' })).success).toBe(false);
		expect(appendChange.schema.safeParse(change({ hardware: 'toaster' })).success).toBe(false);
		expect(appendChange.schema.safeParse(change({ key: 'Bad Key' })).success).toBe(false);
		expect(appendChange.schema.safeParse(change({ source: 'robot' })).success).toBe(false);
		expect(appendChange.schema.safeParse(change({ changedBy: { _id: 'u1', username: 'a', x: 1 } })).success).toBe(false);
		expect(appendChange.schema.safeParse(change({ extra: 1 })).success).toBe(false);
	});
});

describe('logs.appendDeviceEvent', () => {
	const ev = (extra: Record<string, unknown> = {}) => ({ _id: 'e1', deviceId: 'robot-arm-pi', eventType: 'robot_arm.thermal', success: false, errorMessage: 'Pi hot', eventData: { level: 'hot' }, createdAt: AT, ...extra });

	it('inserts once, robot arm events only', async () => {
		expect(await run(appendDeviceEvent, ev())).toEqual({ id: 'e1', inserted: true });
		expect(await run(appendDeviceEvent, ev(), { requestId: 'req-0000000002' })).toEqual({ id: 'e1', inserted: false });
		expect(appendDeviceEvent.schema.safeParse(ev({ eventType: 'particle.webhook' })).success).toBe(false);
		expect(appendDeviceEvent.schema.safeParse(ev({ cartridgeUuid: 'x' })).success).toBe(false);
	});
});

describe('logs.appendChuteScan / logs.closeChuteWarning', () => {
	const scan = (extra: Record<string, unknown> = {}) => ({ _id: 's1', at: AT, ok: false, code: null, label: false, error: 'Nothing Read', piScanId: 'pi-1', ...extra });

	it('inserts once by id and once by the Pi scan id', async () => {
		expect(await run(appendChuteScan, scan())).toEqual({ id: 's1', inserted: true });
		expect(await run(appendChuteScan, scan(), { requestId: 'req-0000000002' })).toMatchObject({ inserted: false });
		expect(await run(appendChuteScan, scan({ _id: 's2' }), { requestId: 'req-0000000003' })).toMatchObject({ inserted: false, duplicate: true });
		expect(fakes.chute.docs.size).toBe(1);
		expect(appendChuteScan.schema.safeParse(scan({ dismissedAt: AT })).success).toBe(false);
	});

	it('closes one failed scan by id, keeps its history, and leaves a closed one alone', async () => {
		fakes.chute.docs.set('s1', { _id: 's1', ok: false, dismissedAt: null, dismissedBy: null });
		const r = await run(closeChuteWarning, {}, { target: 's1' });
		expect(r).toEqual({ id: 's1', changed: true });
		expect(fakes.chute.docs.get('s1').dismissedBy).toEqual({ _id: 'u1', username: 'alice' });
		const h = History.rows();
		expect(h).toHaveLength(1);
		expect(h[0]).toMatchObject({ collection: 'robot_arm_chute_scans', docId: 's1', op: 'update', before: { dismissedAt: null, dismissedBy: null } });
		expect(await run(closeChuteWarning, {}, { target: 's1', requestId: 'req-0000000002' })).toEqual({ id: 's1', changed: false });
		expect(History.rows()).toHaveLength(1);
		// Only its own record was addressed.
		expect(fakes.chute.filters.every((f: any) => f._id === 's1')).toBe(true);
	});

	it('does not close a scan that read fine, and refuses data', async () => {
		fakes.chute.docs.set('ok1', { _id: 'ok1', ok: true, dismissedAt: null });
		expect(await run(closeChuteWarning, {}, { target: 'ok1' })).toEqual({ id: 'ok1', changed: false });
		await expect(run(closeChuteWarning, {}, { target: 'none' })).rejects.toThrow('Record Not Found');
		expect(closeChuteWarning.schema.safeParse({ dismissedAt: AT }).success).toBe(false);
		expect(closeChuteWarning.target).toBe('required');
	});
});

describe('logs.appendOt2Sync', () => {
	const state = (cursor: number, done = false) => ({ robot: { _id: 'r1', name: 'B07' }, cursor, done, runStatus: 'running', protocolName: 'Wax', runCreatedAt: AT, syncedAt: AT });

	it('makes the cursor row once, then moves it with history', async () => {
		expect(await run(appendOt2Sync, state(5), { target: 'run-1' })).toEqual({ id: 'run-1', inserted: true, changed: true });
		expect(await run(appendOt2Sync, state(5), { target: 'run-1', requestId: 'req-0000000002' })).toMatchObject({ changed: false });
		expect(await run(appendOt2Sync, state(9, true), { target: 'run-1', requestId: 'req-0000000003' })).toMatchObject({ changed: true });
		expect(fakes.sync.docs.get('run-1')).toMatchObject({ cursor: 9, done: true });
		expect(History.rows()[0]).toMatchObject({ collection: 'ot2_move_syncs', docId: 'run-1', before: { cursor: 5, done: false }, after: { cursor: 9, done: true } });
		expect(appendOt2Sync.schema.safeParse({ ...state(1), robot: { _id: 'r1', name: 'B07', slot: 'B07' } }).success).toBe(false);
		expect(appendOt2Sync.schema.safeParse({ ...state(1), cursor: -1 }).success).toBe(false);
	});
});

describe('logs.appendLinkSamples', () => {
	const sample = (id: string, extra: Record<string, unknown> = {}) => ({ _id: id, robotId: 'r1', deviceId: 'ot2-b07-bridge', at: AT, source: 'imac', paths: [{ name: 'wifi', lossPct: 0, rttMs: 4 }], ...extra });

	it('inserts a bounded batch once, strict to the nested shapes', async () => {
		expect(await run(appendLinkSamples, { rows: [sample('l1'), sample('l2')] })).toEqual({ rows: 2, inserted: 2 });
		expect(await run(appendLinkSamples, { rows: [sample('l1')] }, { requestId: 'req-0000000002' })).toEqual({ rows: 1, inserted: 0 });
		expect(appendLinkSamples.schema.safeParse({ rows: [sample('l1', { paths: [{ name: 'wifi', extra: 1 }] })] }).success).toBe(false);
		expect(appendLinkSamples.schema.safeParse({ rows: [sample('l1', { iface: { eth0: { carrier: true, mac: 'x' } } })] }).success).toBe(false);
		expect(appendLinkSamples.schema.safeParse({ rows: Array.from({ length: 201 }, (_, i) => sample(`l${i}`)) }).success).toBe(false);
	});
});
