/**
 * Floor Write API wave 3 (2026-12-11), area 1 call sites: on the floor an Opentron write is a
 * signed call as the request's user; off the floor it is the same Mongo write as before.
 * The Labware Position Check save and the refusal as an HTTP error as worked examples.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ floor: false }));
vi.mock('$lib/server/floor/config', () => ({ floorEnabled: () => flags.floor }));

const db = vi.hoisted(() => ({ prev: null as Record<string, any> | null, updateOne: [] as unknown[][], audits: [] as unknown[] }));
vi.mock('$lib/server/db', () => {
	const model = {
		findOne: () => ({ lean: async () => db.prev }),
		find: () => ({ lean: async () => [] }),
		updateOne: async (...a: unknown[]) => void db.updateOne.push(a),
		create: async () => {}
	};
	return { connectDB: async () => {}, RobotLabwareOffset: model, AuditLog: { create: async (r: unknown) => void db.audits.push(r) }, generateId: () => 'gen-id' };
});
vi.mock('$lib/server/services/deck-calibration/rack-offsets', () => ({ checkRackOffset: () => null }));

const { _setFloorSender, withFloorActor } = await import('$lib/server/floor/api-write');
const { _setFloorApi } = await import('$lib/server/floor/motion-writes');
const { withArmActor } = await import('$lib/server/robot-arm-move-log');
const { saveLpcOffsets } = await import('./lpc-offsets');
const { floorWriteHttp } = await import('./floor-writes');

type Sent = { permission: string; req: { target?: { id: string }; data: any }; queue?: boolean };
let sent: Sent[] = [];
let answer: { ok: true; result?: unknown } | { ok: false; status: number | null; error: string } = { ok: true, result: { id: 'x', changed: true } };
const SID = 'a'.repeat(64);
const asUser = <T>(fn: () => Promise<T>) =>
	withArmActor({ user: { _id: 'u1', username: 'alice' }, from: '/opentrons-clone/b07/lpc', sessionId: SID }, () => withFloorActor({ sessionId: SID, userId: 'u1', username: 'alice' }, fn));

const offset = { definitionUri: 'custom_beta/rack/1', loadName: 'rack', slotName: '7', vector: { x: 0.5, y: 0, z: -1 } };

beforeEach(() => {
	flags.floor = false;
	sent = [];
	answer = { ok: true, result: { id: 'x', changed: true } };
	db.prev = null;
	db.updateOne = [];
	db.audits = [];
	_setFloorSender(async (permission, req, opts) => {
		sent.push({ permission, req: req as Sent['req'], queue: opts.queue });
		return answer;
	});
	_setFloorApi(async (permission, req, opts) => {
		sent.push({ permission, req: req as Sent['req'], queue: opts.queue });
		return { ok: true, result: null };
	});
});

describe('saveLpcOffsets', () => {
	it('off the floor: the upsert and AuditLog row as before, nothing sent', async () => {
		await saveLpcOffsets({ robotId: 'b07', offsets: [offset], user: { _id: 'u1', username: 'alice' } });
		expect(db.updateOne).toHaveLength(1);
		expect(db.audits).toHaveLength(1);
		expect(sent).toEqual([]);
	});

	it('on the floor: a new row is settings.createLabwareOffset, the audit logs.appendAudit; no Atlas write', async () => {
		flags.floor = true;
		await asUser(() => saveLpcOffsets({ robotId: 'b07', protocolId: 'p1', offsets: [offset], user: { _id: 'u1', username: 'alice' } }));
		await new Promise((r) => setTimeout(r, 0));
		expect(db.updateOne).toEqual([]);
		expect(db.audits).toEqual([]);
		expect(sent.map((s) => s.permission)).toEqual(['settings.createLabwareOffset', 'logs.appendAudit']);
		expect(sent[0].req.data).toMatchObject({ id: 'gen-id', doc: { robotId: 'b07', definitionUri: 'custom_beta/rack/1', slotName: '7', source: 'lpc', vector: offset.vector } });
		expect(sent[1].req.data).toMatchObject({ tableName: 'robot_labware_offsets', recordId: 'b07', action: 'save_lpc_offsets' });
		// What the cloud's strict schemas take.
		const { getPermission } = await import('$lib/server/floor-api/registry');
		expect(getPermission('settings.createLabwareOffset')!.schema.safeParse(sent[0].req.data).success).toBe(true);
		expect(getPermission('logs.appendAudit')!.schema.safeParse(sent[1].req.data).success).toBe(true);
	});

	it('on the floor: an existing row is settings.updateLabwareOffset by its id, the old vector pushed on its history', async () => {
		flags.floor = true;
		db.prev = { _id: 'off1', vector: { x: 1, y: 1, z: 1 }, source: 'studio' };
		await asUser(() => saveLpcOffsets({ robotId: 'b07', offsets: [offset], user: { _id: 'u1', username: 'alice' } }));
		expect(sent[0]).toMatchObject({ permission: 'settings.updateLabwareOffset', req: { target: { id: 'off1' } } });
		expect(sent[0].req.data.push.history).toMatchObject({ position: 0, slice: 10, each: [{ vector: { x: 1, y: 1, z: 1 }, source: 'studio' }] });
		expect(sent[0].req.data.set).toMatchObject({ source: 'lpc', vector: offset.vector });
		const { getPermission } = await import('$lib/server/floor-api/registry');
		expect(getPermission('settings.updateLabwareOffset')!.schema.safeParse(sent[0].req.data).success).toBe(true);
	});
});

describe('floorWriteHttp', () => {
	it('answers a refusal as an HTTP error with the API status and message', async () => {
		flags.floor = true;
		answer = { ok: false, status: 409, error: 'Another Labware Has This Id' };
		await expect(asUser(() => floorWriteHttp('opentron.saveLabware', { target: { id: 'lw1' }, data: {} }))).rejects.toMatchObject({ status: 409, body: { message: 'Another Labware Has This Id' } });
		answer = { ok: false, status: null, error: 'Needs The Internet' };
		await expect(asUser(() => floorWriteHttp('opentron.saveLabware', { target: { id: 'lw1' }, data: {} }))).rejects.toMatchObject({ status: 503 });
	});
});
