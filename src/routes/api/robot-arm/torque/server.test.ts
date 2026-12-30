/**
 * Torque and Stop per Robot Arm Set (2026-12-11): the picked Set's arm. A Set
 * that cannot be read never blocks either: they go to the default Set's arm.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => {
	const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
	return {
		SET2,
		picked: null as unknown,
		failPick: false,
		calls: [] as { set: unknown; method: string }[],
		audits: [] as Record<string, unknown>[],
		changes: [] as unknown[],
		stopSets: [] as unknown[]
	};
});

vi.mock('$lib/server/permissions', () => ({ requirePermission: () => {} }));
vi.mock('$lib/server/db', () => ({ AuditLog: { create: async (d: Record<string, unknown>) => h.audits.push(d) }, generateId: () => 'a1' }));
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/robot-arm-change-log', () => ({ logArmChange: async (_u: unknown, _e: unknown, opts: unknown) => h.changes.push(opts) }));
vi.mock('$lib/server/robot-arm-set', () => ({
	selectedRobotArmSet: async () => {
		if (h.failPick) throw new Error('db down');
		return h.picked;
	}
}));
vi.mock('$lib/server/robot-arm-client', () => ({
	armClientFor: (set: unknown) => ({
		listServos: async () => {
			h.calls.push({ set, method: 'listServos' });
			return [1, 2, 3, 4, 5, 6].map((id) => ({ id, torque: true }));
		},
		getActive: async () => {
			h.calls.push({ set, method: 'getActive' });
			return { active: null };
		},
		setTorque: async () => h.calls.push({ set, method: 'setTorque' }),
		holdServos: async () => h.calls.push({ set, method: 'holdServos' })
	})
}));
vi.mock('$lib/server/robot-arm-stop', () => ({
	stopArm: async (_u: unknown, set: unknown) => {
		h.stopSets.push(set);
		return { torqueOn: true, stoppedRunId: null, message: 'ok' };
	}
}));

import { GET, POST } from './+server';
import { POST as STOP } from '../stop/+server';

const user = { _id: 'u1', username: 'alex' };
const cookies = { get: () => undefined };
const post = (body: unknown) => POST({ locals: { user }, cookies, request: new Request('http://bims/api/robot-arm/torque', { method: 'POST', body: JSON.stringify(body) }) } as any);

beforeEach(() => {
	h.picked = h.SET2;
	h.failPick = false;
	for (const a of [h.calls, h.audits, h.changes, h.stopSets]) a.length = 0;
});

describe('torque per Set', () => {
	it("reads the picked Set's servos", async () => {
		await GET({ locals: { user }, cookies } as any);
		expect(h.calls).toEqual([{ set: h.SET2, method: 'listServos' }]);
	});

	it("turns the picked Set's torque off and on, and logs it on that Set", async () => {
		await post({ enable: false });
		await post({ enable: true });
		expect(h.calls.filter((c) => c.method !== 'listServos')).toEqual([
			{ set: h.SET2, method: 'getActive' },
			{ set: h.SET2, method: 'setTorque' },
			{ set: h.SET2, method: 'getActive' },
			{ set: h.SET2, method: 'holdServos' }
		]);
		expect(h.audits.map((a) => (a.newData as Record<string, unknown>).setId)).toEqual(['s2', 's2']);
		expect(h.changes).toEqual([{ set: h.SET2 }, { set: h.SET2 }]);
	});

	it("no Set row, or a Set that cannot be read: the default Set's arm", async () => {
		h.picked = null;
		await post({ enable: false });
		h.failPick = true;
		await post({ enable: false });
		expect(h.calls.filter((c) => c.method === 'setTorque').map((c) => c.set)).toEqual([undefined, undefined]);
		expect(h.audits.every((a) => !('setId' in (a.newData as Record<string, unknown>)))).toBe(true);
	});
});

describe('Stop per Set', () => {
	it('stops the picked Set', async () => {
		await STOP({ locals: { user }, cookies } as any);
		expect(h.stopSets).toEqual([h.SET2]);
	});

	it("still stops when the Set cannot be read: the default Set's arm", async () => {
		h.failPick = true;
		const res = await STOP({ locals: { user }, cookies } as any);
		expect(res.status).toBe(200);
		expect(h.stopSets).toEqual([undefined]);
	});
});
