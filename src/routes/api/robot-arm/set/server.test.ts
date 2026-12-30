/**
 * The Set picker endpoint: checks the user, then keeps the picked Set in the
 * cookie. No DB: permissions and the Set lookup are mocked.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { requirePermission } = vi.hoisted(() => ({ requirePermission: vi.fn() }));
vi.mock('$lib/server/permissions', () => ({ requirePermission }));
vi.mock('$lib/server/robot-arm-set', () => ({
	SET_COOKIE: 'bims_arm_set',
	getRobotArmSet: async (ref: { setId?: string }) =>
		ref.setId === 's2' ? { _id: 's2', number: 2, name: 'Robot 4 B14 Set', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } } : null
}));

import { POST } from './+server';

const jar = () => ({ set: vi.fn(), get: vi.fn(), getAll: vi.fn(), delete: vi.fn(), serialize: vi.fn() });
const call = (body: unknown, cookies = jar(), user: unknown = { _id: 'u1', username: 'u' }) =>
	POST({
		locals: { user },
		cookies,
		request: new Request('http://x/api/robot-arm/set', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
	} as never) as Promise<Response>;

describe('POST /api/robot-arm/set', () => {
	beforeEach(() => requirePermission.mockReset());

	it('needs a user and manufacturing:write, like the Run page switchSet', async () => {
		const c = jar();
		await expect(call({ setId: 's2' }, c, null)).rejects.toMatchObject({ status: 401 });
		expect(c.set).not.toHaveBeenCalled();
		await call({ setId: 's2' });
		expect(requirePermission).toHaveBeenCalledWith(expect.anything(), 'manufacturing:write');
	});

	it('a refused permission sets no cookie', async () => {
		requirePermission.mockImplementationOnce(() => {
			throw Object.assign(new Error('Permission denied'), { status: 403 });
		});
		const c = jar();
		await expect(call({ setId: 's2' }, c)).rejects.toMatchObject({ status: 403 });
		expect(c.set).not.toHaveBeenCalled();
	});

	it('keeps the picked Set in the cookie and returns its name', async () => {
		const c = jar();
		const res = await call({ setId: 's2' }, c);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ set: { _id: 's2', name: 'Robot 4 B14 Set' } });
		expect(c.set).toHaveBeenCalledWith('bims_arm_set', 's2', expect.objectContaining({ path: '/', httpOnly: true, sameSite: 'lax' }));
	});

	it('an unknown Set is a 404, an empty or unreadable body a 400; the cookie is left alone', async () => {
		const c = jar();
		const unknown = await call({ setId: 'nope' }, c);
		expect(unknown.status).toBe(404);
		expect(await unknown.json()).toEqual({ error: 'Set Not Found' });
		expect((await call({}, c)).status).toBe(400);
		expect((await call('not json', c)).status).toBe(400);
		expect(c.set).not.toHaveBeenCalled();
	});
});
