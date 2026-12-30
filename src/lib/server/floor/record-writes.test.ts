/**
 * Floor Write API wave 2 call sites (2026-12-11): on the floor a settings/records
 * write is one signed call as the request's user; off the floor it is the same
 * single Mongo write as before. Rack offsets as a worked call site.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ floor: false }));
vi.mock('$lib/server/floor/config', () => ({ floorEnabled: () => flags.floor }));

const offsets = vi.hoisted(() => ({ prev: null as Record<string, any> | null, updateOne: [] as unknown[][], audits: [] as unknown[] }));
vi.mock('$lib/server/db', () => {
	const model = { findOne: () => ({ lean: async () => offsets.prev }), updateOne: async (...a: unknown[]) => void offsets.updateOne.push(a), create: async () => {} };
	return { connectDB: async () => {}, RobotLabwareOffset: model, ArmLineLabwareOffset: model, AuditLog: { create: async (r: unknown) => void offsets.audits.push(r) }, generateId: () => 'gen-id' };
});
vi.mock('$lib/server/services/deck-calibration/resolve', () => ({ resolveLabwareDefinition: async () => ({ uri: 'opentrons/tiprack/1' }) }));

const { _setFloorSender, floorWrite, withFloorActor, floorAudit } = await import('./api-write');
const { createRecord, saveRecord, updateRecord } = await import('./record-writes');
const { saveRackOffset, revertRackOffset } = await import('$lib/server/services/deck-calibration/rack-offsets');

type Sent = { permission: string; req: { target?: { id: string }; data: any }; opts: { actor: unknown; queue?: boolean } };
let sent: Sent[] = [];
let answer: { ok: true; result?: unknown; queued?: true } | { ok: false; status: number | null; error: string } = { ok: true, result: { id: 'x', changed: true } };
const ACTOR = { sessionId: 'a'.repeat(64), userId: 'u1', username: 'alice' };
const asUser = <T>(fn: () => Promise<T>) => withFloorActor(ACTOR, fn);

function fakeModel() {
	return { create: vi.fn(async () => {}), updateOne: vi.fn(async () => ({})) };
}

beforeEach(() => {
	flags.floor = false;
	sent = [];
	answer = { ok: true, result: { id: 'x', changed: true } };
	offsets.prev = null;
	offsets.updateOne = [];
	offsets.audits = [];
	_setFloorSender(async (permission, req, opts) => {
		sent.push({ permission, req: req as Sent['req'], opts });
		return answer;
	});
});

describe('floorWrite', () => {
	it('sends as the request’s user, with dates as JSON', async () => {
		flags.floor = true;
		const at = new Date('2026-12-11T15:00:00Z');
		await asUser(() => floorWrite('settings.updatePose', { target: { id: 'p1' }, data: { set: { at, gone: undefined } } }));
		expect(sent[0]).toMatchObject({ permission: 'settings.updatePose', req: { target: { id: 'p1' }, data: { set: { at: at.toISOString() } } }, opts: { actor: ACTOR } });
		expect('gone' in sent[0].req.data.set).toBe(false);
	});

	it('refuses with no signed-in request, and passes a refusal on (Needs The Internet)', async () => {
		await expect(floorWrite('settings.updatePose', { target: { id: 'p1' }, data: {} })).rejects.toThrow('Sign In Again');
		answer = { ok: false, status: null, error: 'Needs The Internet' };
		await expect(asUser(() => floorWrite('settings.updatePose', { target: { id: 'p1' }, data: {} }))).rejects.toMatchObject({ message: 'Needs The Internet', status: 503 });
	});

	it('floorAudit is queued and never throws', async () => {
		answer = { ok: false, status: 400, error: 'Invalid Data' };
		await expect(asUser(() => floorAudit({ tableName: 'robot_arm_poses', recordId: 'p1', action: 'robot_arm.animate.pose_save', details: { a: 1 } }))).resolves.toBeUndefined();
		expect(sent[0]).toMatchObject({ permission: 'logs.appendAudit', opts: { queue: true }, req: { data: { tableName: 'robot_arm_poses', recordId: 'p1', action: 'robot_arm.animate.pose_save' } } });
	});
});

describe('record writes: the floor calls the API, Vercel writes as before', () => {
	it('createRecord', async () => {
		const m = fakeModel();
		await createRecord('settings.createTag', m, { _id: 't1', name: 'A' });
		expect(m.create).toHaveBeenCalledWith({ _id: 't1', name: 'A' });
		expect(sent).toEqual([]);
		flags.floor = true;
		const f = fakeModel();
		await asUser(() => createRecord('settings.createTag', f, { _id: 't2', name: 'B' }));
		expect(f.create).not.toHaveBeenCalled();
		expect(sent[0]).toMatchObject({ permission: 'settings.createTag', req: { data: { id: 't2', doc: { name: 'B' } } } });
		expect(sent[0].req.target).toBeUndefined();
	});

	it('updateRecord with $set and $push', async () => {
		const m = fakeModel();
		await updateRecord('records.updateCleanup', m, 'c1', { set: { title: 'T' }, push: { savedAs: { each: [{ name: 'n' }] } } });
		expect(m.updateOne).toHaveBeenCalledWith({ _id: 'c1' }, { $set: { title: 'T' }, $push: { savedAs: { $each: [{ name: 'n' }] } } });
		flags.floor = true;
		const f = fakeModel();
		await asUser(() => updateRecord('records.updateCleanup', f, 'c1', { set: { title: 'T' }, push: { savedAs: { each: [{ name: 'n' }] } } }));
		expect(f.updateOne).not.toHaveBeenCalled();
		expect(sent[0]).toMatchObject({ permission: 'records.updateCleanup', req: { target: { id: 'c1' }, data: { set: { title: 'T' }, push: { savedAs: { each: [{ name: 'n' }] } } } } });
	});

	it('saveRecord is an upsert by id off the floor and settings.save<Noun> on it', async () => {
		const m = fakeModel();
		await saveRecord('settings.saveWaxFillSettings', m, 'default', { set: { robotId: 'b07' } });
		expect(m.updateOne).toHaveBeenCalledWith({ _id: 'default' }, { $set: { robotId: 'b07' } }, { upsert: true });
		flags.floor = true;
		await asUser(() => saveRecord('settings.saveWaxFillSettings', m, 'default', { set: { robotId: 'b07' } }));
		expect(m.updateOne).toHaveBeenCalledTimes(1);
		expect(sent[0]).toMatchObject({ permission: 'settings.saveWaxFillSettings', req: { target: { id: 'default' }, data: { set: { robotId: 'b07' } } } });
	});
});

describe('rack offsets', () => {
	const user = { _id: 'u1', username: 'alice' };
	const prev = { _id: 'off1', robotId: 'b07', vector: { x: 1, y: 0, z: 0 }, taughtBy: user, taughtAt: new Date('2026-12-01'), source: 'studio', note: null, history: [{ vector: { x: 0, y: 0, z: 0 }, note: 'first' }] };

	it('off the floor: the upsert and audit row as before', async () => {
		offsets.prev = prev;
		await saveRackOffset({ robotId: 'b07', loadName: 'cosmasanddamian_96_tiprack_20ul', delta: { x: 1, y: 0, z: 0 }, user } as any).catch((e) => {
			throw new Error(`rack not offsettable in this test: ${e.message}`);
		});
		expect(offsets.updateOne).toHaveLength(1);
		expect(offsets.updateOne[0][2]).toEqual({ upsert: true });
		expect(sent).toEqual([]);
		expect(offsets.audits).toHaveLength(1);
	});

	it('on the floor: the existing row is updated by id, the old vector pushed in front; no Mongo write', async () => {
		flags.floor = true;
		offsets.prev = prev;
		await asUser(() => saveRackOffset({ robotId: 'b07', loadName: 'cosmasanddamian_96_tiprack_20ul', delta: { x: 1, y: 0, z: 0 }, user } as any));
		expect(offsets.updateOne).toEqual([]);
		const call = sent.find((s) => s.permission === 'settings.updateLabwareOffset')!;
		expect(call.req.target).toEqual({ id: 'off1' });
		expect(call.req.data.set.vector).toEqual({ x: 2, y: 0, z: 0 });
		expect(call.req.data.push.history).toMatchObject({ position: 0, slice: 10, each: [{ vector: { x: 1, y: 0, z: 0 } }] });
		expect(sent.some((s) => s.permission === 'logs.appendAudit')).toBe(true);
	});

	it('on the floor: no row yet creates one; revert sets the history without its first entry (no $pop)', async () => {
		flags.floor = true;
		await asUser(() => saveRackOffset({ robotId: 'b07', loadName: 'cosmasanddamian_96_tiprack_20ul', vector: { x: 1, y: 1, z: 0 }, user } as any));
		expect(sent[0]).toMatchObject({ permission: 'settings.createLabwareOffset', req: { data: { id: 'gen-id', doc: { robotId: 'b07', definitionUri: 'opentrons/tiprack/1', vector: { x: 1, y: 1, z: 0 } } } } });
		sent = [];
		offsets.prev = prev;
		await asUser(() => revertRackOffset({ robotId: 'b07', loadName: 'cosmasanddamian_96_tiprack_20ul', user }));
		expect(sent[0]).toMatchObject({ permission: 'settings.updateLabwareOffset', req: { target: { id: 'off1' }, data: { set: { vector: { x: 0, y: 0, z: 0 }, source: 'revert', history: [] } } } });
		expect(offsets.updateOne).toEqual([]);
	});
});
