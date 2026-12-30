import { describe, it, expect, vi, beforeEach } from 'vitest';

// The Change Log and the chute scan warning read by Robot Arm Set (Step 7): Set 1 = its rows and the
// rows without a setId; Set N = its own; no Set = every row, as before.

const h = vi.hoisted(() => ({ queries: [] as { model: string; q: unknown }[] }));

vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/utils', () => ({ generateId: () => 'id' }));
vi.mock('./robot-arm-set', () => ({ setStamp: async () => ({}) }));
vi.mock('./db/models', () => {
	const chain = { sort: () => chain, limit: () => chain, select: () => chain, lean: async () => null };
	const many: Record<string, unknown> = { lean: async () => [] };
	many.sort = many.limit = many.select = () => many;
	const model = (name: string) => ({
		find: (q: unknown) => {
			h.queries.push({ model: name, q });
			return many;
		},
		findOne: (q: unknown) => {
			h.queries.push({ model: name, q });
			return chain;
		},
		countDocuments: async (q: unknown) => {
			h.queries.push({ model: name, q });
			return 0;
		},
		updateMany: async (q: unknown) => {
			h.queries.push({ model: name, q });
			return { modifiedCount: 0 };
		}
	});
	return {
		RobotArmChange: model('changes'),
		RobotArmChuteScan: model('chute'),
		RobotArmMove: model('moves'),
		AuditLog: { create: async () => ({}) },
		OpentronsRobot: model('robots'),
		OpentronProtocol: model('protocols')
	};
});

const { listArmChanges, lastLoggedValue } = await import('./robot-arm-change-log');
const { chuteScanWarning, closeChuteWarning } = await import('./robot-arm-chute-scan');

const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' } };
const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
const text = (q: unknown) => JSON.stringify(q);

describe('Change Log per Set', () => {
	beforeEach(() => {
		h.queries.length = 0;
	});

	it('Set 1 reads its rows and the unstamped ones; Set 2 only its own; none = all', async () => {
		await listArmChanges({ set: SET1 });
		await listArmChanges({ set: SET2 });
		await listArmChanges();
		expect(h.queries.map((x) => x.q)).toEqual([{ setId: { $in: ['s1', null] } }, { setId: 's2' }, {}]);
	});

	it("the servo gains test compares against the Set's own logged gain", async () => {
		await lastLoggedValue('servo.p_coefficient', 'servo:2', SET2);
		expect(h.queries[0].q).toEqual({ $and: [{ key: 'servo.p_coefficient', target: 'servo:2', source: { $ne: 'test' } }, { setId: 's2' }] });
	});
});

describe('chute scan warning per Set', () => {
	beforeEach(() => {
		h.queries.length = 0;
	});

	it("Set 2's warning and Close touch only Set 2's scans", async () => {
		await chuteScanWarning(new Date(), SET2);
		await closeChuteWarning({ _id: 'u1', username: 'alex' }, new Date(), SET2);
		expect(h.queries.every((x) => text(x.q).includes('"setId":"s2"'))).toBe(true);
	});

	it("Set 1's include the scans from before Step 4", async () => {
		await chuteScanWarning(new Date(), SET1);
		expect(text(h.queries[0].q)).toContain('"setId":{"$in":["s1",null]}');
	});

	it('no Set: every scan, as before', async () => {
		await chuteScanWarning(new Date());
		await closeChuteWarning({ _id: 'u1', username: 'alex' });
		expect(h.queries.every((x) => !text(x.q).includes('setId'))).toBe(true);
	});
});
