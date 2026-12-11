/**
 * Movement Log device reads: the route checks the user and hands back the
 * sync result. No DB: permissions and the sync are mocked.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { requirePermission, syncMoveLogDevices, selectedRobotArmSet } = vi.hoisted(() => ({
	requirePermission: vi.fn(),
	syncMoveLogDevices: vi.fn(async (_set?: unknown) => ({ ot2: [{ robot: 'B14', logged: 2, pending: false, error: null }], gpio: null, video: null, wrote: true })),
	selectedRobotArmSet: vi.fn(async (cookies: { get(n: string): string | undefined }) => {
		const picked = cookies.get('bims_arm_set');
		return picked ? { _id: picked, number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } } : null;
	})
}));
vi.mock('$lib/server/permissions', () => ({ requirePermission }));
vi.mock('$lib/server/move-log-sync', () => ({ syncMoveLogDevices }));
vi.mock('$lib/server/robot-arm-set', () => ({ selectedRobotArmSet }));

import { POST } from './+server';

const call = (user: unknown = { _id: 'u1', username: 'u' }, picked?: string) =>
	POST({ locals: { user }, cookies: { get: (n: string) => (n === 'bims_arm_set' ? picked : undefined) } } as never) as Promise<Response>;

describe('POST sync', () => {
	beforeEach(() => {
		syncMoveLogDevices.mockClear();
		requirePermission.mockClear();
	});

	it('needs a user and manufacturing:read', async () => {
		await expect(call(null)).rejects.toMatchObject({ status: 401 });
		expect(syncMoveLogDevices).not.toHaveBeenCalled();
		await call();
		expect(requirePermission).toHaveBeenCalledWith(expect.anything(), 'manufacturing:read');
	});

	it('returns the device reads and whether rows were written', async () => {
		const body = await (await call()).json();
		expect(body).toEqual({ ot2: [{ robot: 'B14', logged: 2, pending: false, error: null }], gpio: null, video: null, wrote: true });
	});

	it("reads the picked Set's Pi; no Set row = the default, as before", async () => {
		await call(undefined, 's2');
		expect(syncMoveLogDevices).toHaveBeenLastCalledWith(expect.objectContaining({ _id: 's2' }));
		await call();
		expect(syncMoveLogDevices).toHaveBeenLastCalledWith(null);
	});

	it('a failed read is a 500 with its message', async () => {
		syncMoveLogDevices.mockRejectedValueOnce(new Error('bridge down'));
		await expect(call()).rejects.toMatchObject({ status: 500, body: { message: 'bridge down' } });
	});
});
