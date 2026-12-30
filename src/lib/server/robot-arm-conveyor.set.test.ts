import { describe, it, expect, vi, beforeEach } from 'vitest';

// The conveyor belt per Robot Arm Set (2026-12-11): the picked Set's Pi, its Setup's
// default pulse (Set 1 keeps 'default'), audit rows under its Pi's device id.

const h = vi.hoisted(() => {
	const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' }, legacy: { settingsId: 'default', deviceEventId: 'robot-arm-pi' } };
	const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
	return {
		SET1,
		SET2,
		picked: null as unknown,
		calls: [] as { set: unknown; method: string }[],
		settingsReads: [] as string[],
		settingsWrites: [] as string[],
		audits: [] as Record<string, unknown>[],
		changes: [] as unknown[]
	};
});

vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db', () => ({ AuditLog: { create: async (d: Record<string, unknown>) => h.audits.push(d) }, generateId: () => 'a1' }));
vi.mock('$lib/server/db/models', () => ({
	ArmWaxFillSettings: {
		findById: (id: string) => {
			h.settingsReads.push(id);
			return { select: () => ({ lean: async () => ({ conveyorPulseMs: 700 }) }) };
		},
		updateOne: async (f: { _id: string }) => h.settingsWrites.push(f._id)
	}
}));
vi.mock('$lib/server/permissions', () => ({ requirePermission: () => {} }));
vi.mock('$lib/server/robot-arm-change-log', () => ({ logArmChange: async (_u: unknown, _e: unknown, opts: unknown) => h.changes.push(opts) }));
vi.mock('$lib/server/robot-arm-client', () => ({
	armClientFor: (set: unknown) => {
		const call = (method: string) => async () => {
			h.calls.push({ set, method });
			return { pin: 22, simulated: false, running: false };
		};
		return { conveyorStatus: call('status'), conveyorPulse: call('pulse'), conveyorStop: call('stop'), conveyorForceOff: call('forceOff') };
	}
}));
vi.mock('$lib/server/robot-arm-set', async () => {
	const real = await vi.importActual<typeof import('./robot-arm-set')>('./robot-arm-set');
	return {
		setKeys: real.setKeys,
		setKeysFor: async (set?: unknown) => real.setKeys(set === undefined ? (h.SET1 as never) : (set as never)),
		selectedRobotArmSet: async () => h.picked
	};
});

const { conveyorActions, loadConveyor } = await import('./robot-arm-conveyor');
const locals = { user: { _id: 'u1', username: 'alex' } } as never;
const form = (fields: Record<string, string>) => {
	const d = new FormData();
	for (const [k, v] of Object.entries(fields)) d.set(k, v);
	return { formData: async () => d } as unknown as Request;
};
const ev = (fields: Record<string, string> = {}) => ({ locals, request: form(fields), cookies: { get: () => undefined } }) as never;

beforeEach(() => {
	h.picked = h.SET2;
	for (const a of [h.calls, h.settingsReads, h.settingsWrites, h.audits, h.changes]) a.length = 0;
});

describe('conveyor per Set', () => {
	it("the panel loads the picked Set's belt and its Setup's default pulse", async () => {
		const v = await loadConveyor(h.SET2 as never);
		expect(h.calls).toEqual([{ set: h.SET2, method: 'status' }]);
		expect(h.settingsReads).toEqual(['s2']);
		expect(v.defaultPulseMs).toBe(700);
	});

	it("Set 1 keeps 'default'; left out is the default Set", async () => {
		await loadConveyor(h.SET1 as never);
		await loadConveyor();
		expect(h.settingsReads).toEqual(['default', 'default']);
		expect(h.calls.map((c) => c.set)).toEqual([h.SET1, undefined]);
	});

	it("pulse, stop and force off go to the picked Set's Pi and audit under its device id", async () => {
		await conveyorActions.conveyorPulse(ev({ pulse_ms: '500', delay_ms: '0' }));
		await conveyorActions.conveyorStop(ev());
		await conveyorActions.conveyorForceOff(ev());
		expect(h.calls).toEqual([
			{ set: h.SET2, method: 'pulse' },
			{ set: h.SET2, method: 'stop' },
			{ set: h.SET2, method: 'forceOff' }
		]);
		expect(h.audits.map((a) => a.recordId)).toEqual(['pi-2', 'pi-2', 'pi-2']);
	});

	it("Set 1's audit rows keep 'robot-arm-pi'", async () => {
		h.picked = h.SET1;
		await conveyorActions.conveyorStop(ev());
		expect(h.audits[0]).toMatchObject({ recordId: 'robot-arm-pi', action: 'robot_arm.conveyor.stop' });
	});

	it("no Set row: the default client and today's ids", async () => {
		h.picked = null;
		await conveyorActions.conveyorStop(ev());
		expect(h.calls).toEqual([{ set: undefined, method: 'stop' }]);
		expect(h.audits[0]).toMatchObject({ recordId: 'robot-arm-pi' });
	});

	it("Save writes the picked Set's Setup and logs the change on that Set", async () => {
		await conveyorActions.conveyorSaveDefault(ev({ default_ms: '800' }));
		expect(h.settingsWrites).toEqual(['s2']);
		expect(h.audits[0]).toMatchObject({ tableName: 'arm_wax_fill_settings', recordId: 's2' });
		expect(h.changes).toEqual([{ set: h.SET2 }]);
	});
});
