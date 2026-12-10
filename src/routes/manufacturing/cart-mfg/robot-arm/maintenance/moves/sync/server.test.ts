/**
 * Movement Log device reads: the route checks the user and hands back the
 * sync result. No DB: permissions and the sync are mocked.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { requirePermission, syncMoveLogDevices } = vi.hoisted(() => ({
	requirePermission: vi.fn(),
	syncMoveLogDevices: vi.fn(async () => ({ ot2: [{ robot: 'B14', logged: 2, pending: false, error: null }], gpio: null, video: null, wrote: true }))
}));
vi.mock('$lib/server/permissions', () => ({ requirePermission }));
vi.mock('$lib/server/move-log-sync', () => ({ syncMoveLogDevices }));

import { POST } from './+server';

const call = (user: unknown = { _id: 'u1', username: 'u' }) => POST({ locals: { user } } as never) as Promise<Response>;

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

	it('a failed read is a 500 with its message', async () => {
		syncMoveLogDevices.mockRejectedValueOnce(new Error('bridge down'));
		await expect(call()).rejects.toMatchObject({ status: 500, body: { message: 'bridge down' } });
	});
});
