/**
 * Calibrate → Home Save on the floor (Floor Write API wave 2, 2026-12-11):
 * settings.saveHome as the request's user and its audit row via logs.appendAudit;
 * off the floor the upsert and AuditLog row as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ floor: false }));
vi.mock('$lib/server/floor/config', () => ({ floorEnabled: () => flags.floor }));

const db = vi.hoisted(() => ({ writes: [] as unknown[][] }));
vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: { create: async (r: unknown) => void db.writes.push(['AuditLog.create', r]) }, generateId: () => 'id' }));
vi.mock('./robot-arm-change-log', () => ({ logArmChange: async () => {} }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmHome: { findById: () => ({ lean: async () => null }), updateOne: async (...a: unknown[]) => void db.writes.push(['RobotArmHome.updateOne', ...a]) },
	RobotArmTagCalibration: { findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) }) }
}));
vi.mock('./robot-arm-set', async (importActual) => {
	const actual = await importActual<typeof import('./robot-arm-set')>();
	return { ...actual, resolveSet: async () => null, setKeys: () => ({ homeId: 'home' }) };
});

const { _setFloorSender, withFloorActor } = await import('$lib/server/floor/api-write');
const { saveHome } = await import('./robot-arm-home');

const user = { _id: 'u1', username: 'alice' };
const positions = [2048, 2048, 2048, 2048, 2048];
let sent: { permission: string; target?: { id: string }; data: any }[] = [];

beforeEach(() => {
	db.writes = [];
	sent = [];
	_setFloorSender(async (permission, req) => {
		sent.push({ permission, target: req.target, data: req.data });
		return { ok: true, result: { id: 'home', changed: true, created: true } };
	});
});

describe('saveHome', () => {
	it('off the floor: the upsert and the AuditLog row, no API call', async () => {
		flags.floor = false;
		await saveHome(user, positions);
		expect(db.writes.map((w) => w[0])).toEqual(['RobotArmHome.updateOne', 'AuditLog.create']);
		expect(db.writes[0].slice(1)).toEqual([{ _id: 'home' }, { $set: { positions, updatedBy: user } }, { upsert: true }]);
		expect(sent).toEqual([]);
	});

	it('on the floor: settings.saveHome then logs.appendAudit; no Mongo write', async () => {
		flags.floor = true;
		await withFloorActor({ sessionId: 'a'.repeat(64), userId: 'u1', username: 'alice' }, () => saveHome(user, positions));
		expect(db.writes).toEqual([]);
		expect(sent.map((s) => s.permission)).toEqual(['settings.saveHome', 'logs.appendAudit']);
		expect(sent[0]).toMatchObject({ target: { id: 'home' }, data: { set: { positions, updatedBy: user } } });
	});

	it('on the floor with the internet down: Needs The Internet, nothing written', async () => {
		flags.floor = true;
		_setFloorSender(async () => ({ ok: false, status: null, error: 'Needs The Internet' }));
		await expect(withFloorActor({ sessionId: 'a'.repeat(64), userId: 'u1', username: 'alice' }, () => saveHome(user, positions))).rejects.toThrow('Needs The Internet');
		expect(db.writes).toEqual([]);
	});
});
