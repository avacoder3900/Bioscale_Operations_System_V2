import { describe, it, expect, vi, beforeEach } from 'vitest';

// The floor's motion / opentron writes (2026-12-11): on the floor they go through floorApi
// as the request's user and session; off the floor the direct Atlas write is unchanged.

let onFloor = false;
const created: Record<string, unknown>[] = [];
vi.mock('./config', () => ({ floorEnabled: () => onFloor }));
vi.mock('../db/connection', () => ({ connectDB: async () => {} }));
vi.mock('../db/models', () => ({
	AuditLog: { create: async (d: Record<string, unknown>) => void created.push(d) },
	RobotArmMove: {},
	RobotArmSet: {},
	OpentronsRobot: {
		findById: () => ({ select: () => ({ lean: async () => ({ studioTip: {} }) }) }),
		updateOne: async (...a: unknown[]) => void created.push({ robotUpdate: a })
	},
	ReagentBatchRecord: {},
	WaxFillingRun: {}
}));
vi.mock('../services/deck-calibration/resolve', () => ({ resolveLabwareDefinition: async () => ({}) }));
vi.mock('../services/deck-calibration/rack-offsets', () => ({ getRackOffset: async () => null, rackSlotFor: () => null, isZero: () => true, rackLineOf: () => 'normal' }));
vi.mock('../opentrons/arm-line-pins', () => ({ pinnedDefinition: async () => null }));

const { withArmActor } = await import('../robot-arm-move-log');
const { _setFloorApi, auditRow, auditDetails, floorActorNow, floorRecord, floorWriteNow, FloorWriteError } = await import('./motion-writes');
const { applyMaintenanceRecord } = await import('../opentrons/maintenance-records');

const SID = 'c'.repeat(64);
const api = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, result: { ok: 1 } }));
const asUser = <T>(fn: () => Promise<T>) => withArmActor({ user: { _id: 'u1', username: 'alice' }, from: '/x', sessionId: SID }, fn);
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
	onFloor = false;
	created.length = 0;
	api.mockReset();
	api.mockImplementation(async () => ({ ok: true as const, result: { ok: 1 } }));
	_setFloorApi(api as never);
});

describe('the actor', () => {
	it("is the request's user and session id; none outside a signed-in request", async () => {
		expect(floorActorNow()).toBeNull();
		await asUser(async () => expect(floorActorNow()).toEqual({ sessionId: SID, userId: 'u1', username: 'alice' }));
		await withArmActor({ user: { _id: 'u1', username: 'alice' }, from: '/x' }, async () => expect(floorActorNow()).toBeNull());
	});
});

describe('auditRow', () => {
	it('off the floor: AuditLog.create as before, no floorApi', async () => {
		await asUser(() => auditRow({ tableName: 'robot_arm_runs', recordId: 'r1', action: 'robot_arm.session.stop', changedBy: 'alice', newData: { a: 1 } }));
		expect(created).toHaveLength(1);
		expect(created[0]).toMatchObject({ tableName: 'robot_arm_runs', recordId: 'r1', action: 'robot_arm.session.stop', newData: { a: 1 } });
		expect(api).not.toHaveBeenCalled();
	});

	it('on the floor: logs.appendAudit, queueable, in the background; never AuditLog.create', async () => {
		onFloor = true;
		await asUser(() => auditRow({ tableName: 'robot_arm_runs', recordId: 'r1', action: 'robot_arm.session.stop', changedBy: 'alice', newData: { a: 1 }, oldData: { b: 2 } }));
		await flush();
		expect(created).toEqual([]);
		expect(api).toHaveBeenCalledWith(
			'logs.appendAudit',
			{ data: { tableName: 'robot_arm_runs', recordId: 'r1', action: 'robot_arm.session.stop', details: { a: 1, oldData: { b: 2 } } } },
			{ actor: { sessionId: SID, userId: 'u1', username: 'alice' }, queue: true }
		);
	});

	it('details too large keep their keys; a record id the API cannot take goes into details', () => {
		expect(auditDetails({ recordId: 'r1', newData: { big: 'x'.repeat(20_000), small: 1 } })).toEqual({ truncated: true, bytes: expect.any(Number), keys: ['big', 'small'] });
		expect(auditDetails({ recordId: 'has space', newData: {} })).toEqual({ recordId: 'has space' });
	});
});

describe('floorWriteNow and floorRecord', () => {
	it('a gating write throws the refusal; a record never throws and is queueable', async () => {
		api.mockImplementation(async () => ({ ok: false as const, status: null, error: 'Needs The Internet' }) as never);
		await asUser(async () => {
			await expect(floorWriteNow('motion.verifiedRun', { target: { id: 'v1' }, data: { phase: 'verify' } })).rejects.toThrow('Needs The Internet');
			await expect(floorWriteNow('motion.verifiedRun', { target: { id: 'v1' }, data: {} })).rejects.toBeInstanceOf(FloorWriteError);
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			await expect(floorRecord('motion.homeCheck', { target: { id: 'c1' }, data: { stopRunId: 'x' } })).resolves.toMatchObject({ ok: false });
			warn.mockRestore();
		});
		expect(api.mock.calls[0][2]).toEqual({ actor: { sessionId: SID, userId: 'u1', username: 'alice' } });
		expect(api.mock.calls[2][2]).toMatchObject({ queue: true });
		await expect(floorWriteNow('motion.verifiedRun', { target: { id: 'v1' }, data: {} })).rejects.toThrow('Not Signed In');
	});
});

describe('call site: OT-2 maintenance records', () => {
	it('off the floor: the AuditLog row and the tip cursor are written directly', async () => {
		await asUser(() => applyMaintenanceRecord('b07', 'alice', { event: 'maintenance_run_open', runId: 'mr1', mount: 'left' }, 'queue'));
		expect(created[0]).toMatchObject({ tableName: 'opentrons_robots', recordId: 'b07', action: 'maintenance_run_open', newData: { runId: 'mr1', mount: 'left', line: 'queue' } });
		expect(api).not.toHaveBeenCalled();
	});

	it('on the floor: opentron.maintenanceRecord and opentron.studioTipPickup, queued, and the verb still answers', async () => {
		onFloor = true;
		await asUser(async () => {
			expect(await applyMaintenanceRecord('b07', 'alice', { event: 'maintenance_run_close', runId: 'mr1' }, 'tailnet')).toEqual({});
			expect(await applyMaintenanceRecord('b07', 'alice', { event: 'studio_tip_pickup', tiprackLoadName: 'opentrons_96_tiprack_20ul', tipWell: 'H12' }, 'queue')).toEqual({ nextTipWell: 'A1' });
		});
		await flush();
		expect(created).toEqual([]);
		expect(api.mock.calls[0].slice(0, 2)).toEqual(['opentron.maintenanceRecord', { target: { id: 'b07' }, data: { event: 'maintenance_run_close', runId: 'mr1', line: 'tailnet', at: expect.any(String) } }]);
		expect(api.mock.calls[1].slice(0, 2)).toEqual(['opentron.studioTipPickup', { target: { id: 'b07' }, data: { profile: 'wax', well: 'H12', at: expect.any(String) } }]);
		expect(api.mock.calls.every((c) => (c[2] as { queue?: boolean }).queue === true)).toBe(true);
	});
});
