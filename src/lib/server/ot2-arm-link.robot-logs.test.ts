import { afterEach, describe, expect, it, vi } from 'vitest';
import { RobotArmMove } from './db/models';

// robot_arm_moves is an immutable log (applyImmutableMiddleware). The real
// model, no database: the middleware runs before anything is sent.

const raw = vi.fn();
vi.mock('./robot-arm-client', () => ({ armClientFor: () => ({ fetchRaw: (...a: unknown[]) => raw(...a) }), afterResponse: () => {} }));
vi.mock('./db/connection', () => ({ connectDB: async () => undefined }));
vi.mock('./robot-arm-set', () => ({
	setStamp: async (robotId?: string | null) => (robotId === 'b07' ? { setId: 's1' } : {}),
	setForRobot: async () => null,
	setKeys: () => ({ settingsId: 'default' })
}));
vi.mock('./opentrons/proxy', () => ({ robotGet: vi.fn(), robotPost: vi.fn(), robotDelete: vi.fn() }));

const { attachRobotLogs } = await import('./ot2-arm-link');

afterEach(() => {
	vi.restoreAllMocks();
	raw.mockReset();
});

describe('robot_arm_moves immutability (real model middleware)', () => {
	it('blocks an update of a Movement Log row', async () => {
		await expect(
			RobotArmMove.updateOne({ _id: 'row-1' }, { $set: { 'detail.robotLogs': { 'server.log': 'x' } } })
		).rejects.toThrow('Immutable log documents cannot be modified');
	});

	it('so the old attachRobotLogs write (updateOne(...).catch(() => null)) was lost without a trace', async () => {
		const result = await RobotArmMove.updateOne({ _id: 'row-1' }, { $set: { 'detail.robotLogs': {}, 'detail.robotLogsAt': new Date() } }).catch(() => null);
		expect(result).toBeNull();
	});
});

describe('attachRobotLogs', () => {
	const hop = { _id: 'hop-1', path: '/maintenance_runs', robot: { _id: 'b07', name: 'Robot 3 B07' } };

	it('writes the logs as a new row linked to the hop, never an update', async () => {
		const create = vi.spyOn(RobotArmMove, 'create').mockResolvedValue({} as never);
		const update = vi.spyOn(RobotArmMove, 'updateOne');
		raw.mockResolvedValue({ status: 200, ok: true, headers: new Headers(), text: 'line 1\nline 2' });
		await attachRobotLogs(hop);
		expect(update).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledTimes(1);
		const row = create.mock.calls[0][0] as unknown as Record<string, any>;
		expect(row).toMatchObject({
			setId: 's1',
			device: 'link',
			kind: 'ot2_robot_logs',
			moveId: 'hop-1',
			what: '/maintenance_runs',
			ok: true,
			error: null,
			robot: { _id: 'b07', name: 'Robot 3 B07' },
			line: 'OT-2 Server Logs  2 Of 2 Read'
		});
		expect(row.detail.robotLogs).toEqual({ 'server.log': 'line 1\nline 2', 'api.log': 'line 1\nline 2' });
		expect(row.detail.robotLogsAt).toBeInstanceOf(Date);
	});

	it('keeps what it could not read, and the row passes the real model validation', async () => {
		let row: Record<string, any> | null = null;
		vi.spyOn(RobotArmMove, 'create').mockImplementation((async (doc: Record<string, unknown>) => {
			row = doc;
			await new RobotArmMove(doc).validate();
			return doc;
		}) as never);
		raw.mockResolvedValueOnce({ status: 500, ok: false, headers: new Headers(), text: 'restarting' }).mockRejectedValueOnce(new Error('fetch failed'));
		await attachRobotLogs(hop);
		expect(row!.ok).toBe(false);
		expect(row!.line).toBe('OT-2 Server Logs  0 Of 2 Read');
		expect(row!.detail.robotLogs['server.log']).toBe('not read: HTTP 500 restarting');
		expect(row!.detail.robotLogs['api.log']).toBe('not read: fetch failed');
	});

	it('never throws when the row cannot be written', async () => {
		vi.spyOn(RobotArmMove, 'create').mockRejectedValue(new Error('db down'));
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		raw.mockResolvedValue({ status: 200, ok: true, headers: new Headers(), text: '' });
		await expect(attachRobotLogs(hop)).resolves.toBeUndefined();
	});
});
