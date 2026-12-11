import { describe, it, expect, vi, beforeEach } from 'vitest';

// Stop per Robot Arm Set (2026-12-10): the picked Set's Pi stops, and its run holder names the run.

const h = vi.hoisted(() => ({
	stopped: [] as string[],
	torque: [] as string[],
	holderSets: [] as unknown[],
	audits: [] as Record<string, unknown>[]
}));

vi.mock('$lib/server/db', () => ({
	AuditLog: { create: async (doc: Record<string, unknown>) => h.audits.push(doc) },
	generateId: () => 'id'
}));
vi.mock('$lib/server/robot-arm-client', () => ({
	armClientFor: (set?: { _id: string } | null) => {
		const key = set === undefined ? 'default' : (set?._id ?? 'none');
		return {
			stop: async () => {
				h.stopped.push(key);
				return { stopped_run_id: null };
			},
			setTorque: async () => {
				h.torque.push(key);
			}
		};
	}
}));
vi.mock('$lib/server/robot-arm-lock', () => ({
	deriveArmHolder: async (set?: unknown) => {
		h.holderSets.push(set);
		return null;
	}
}));

const { stopArm } = await import('./robot-arm-stop');
const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };

describe('stopArm per Set', () => {
	beforeEach(() => {
		h.stopped.length = 0;
		h.torque.length = 0;
		h.holderSets.length = 0;
		h.audits.length = 0;
	});

	it("stops Set 2's arm, reads Set 2's holder and audits the Set", async () => {
		const r = await stopArm({ _id: 'u1', username: 'alex' }, SET2);
		expect(r.torqueOn).toBe(true);
		expect(h.stopped).toEqual(['s2']);
		expect(h.torque).toEqual(['s2']);
		expect(h.holderSets).toEqual([SET2]);
		expect((h.audits[0].newData as Record<string, unknown>).setId).toBe('s2');
	});

	it('left out: the default Set, no setId in the audit, as before', async () => {
		await stopArm({ _id: 'u1', username: 'alex' });
		expect(h.stopped).toEqual(['default']);
		expect(h.holderSets).toEqual([undefined]);
		expect((h.audits[0].newData as Record<string, unknown>).setId).toBeUndefined();
	});
});
