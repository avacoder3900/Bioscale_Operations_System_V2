import { describe, it, expect, vi } from 'vitest';

// The Run / Stage robot menu as a Set picker: the pick is a cookie, never a database write.

const SET2 = vi.hoisted(() => ({ _id: 's2', number: 2, name: 'Robot 4 B14 Set', opentron: { robotId: 'b14' }, armPi: { deviceId: 'arm-pi-2' } }));
vi.mock('./robot-arm-set', () => ({
	SET_COOKIE: 'bims_arm_set',
	getRobotArmSet: async (ref: { setId?: string }) => (ref.setId === 's2' ? SET2 : null)
}));

const { pickSet, rememberSet, setMenu } = await import('./robot-arm-set-picker');

const jar = () => ({ set: vi.fn(), get: vi.fn(), getAll: vi.fn(), delete: vi.fn(), serialize: vi.fn() });

describe('setMenu', () => {
	it('lists Sets by name with the picked one; no Set row gives an empty list', () => {
		const s1 = { ...SET2, _id: 's1', number: 1, name: 'Robot 3 B07 Set' };
		expect(setMenu([s1, SET2], SET2)).toEqual({ sets: [{ _id: 's1', name: 'Robot 3 B07 Set' }, { _id: 's2', name: 'Robot 4 B14 Set' }], setId: 's2' });
		expect(setMenu([], null)).toEqual({ sets: [], setId: null });
	});
});

describe('pickSet', () => {
	it('keeps the picked Set in the cookie', async () => {
		const c = jar();
		expect(await pickSet(c as any, 's2')).toEqual({ success: 'Set: Robot 4 B14 Set.' });
		expect(c.set).toHaveBeenCalledWith('bims_arm_set', 's2', expect.objectContaining({ path: '/', httpOnly: true, sameSite: 'lax' }));
	});

	it('refuses an empty or unknown Set and leaves the cookie alone', async () => {
		const c = jar();
		expect(await pickSet(c as any, '')).toMatchObject({ status: 400 });
		expect(await pickSet(c as any, 'nope')).toMatchObject({ status: 404 });
		expect(c.set).not.toHaveBeenCalled();
	});
});

describe('rememberSet', () => {
	it('keeps the picked Set in the cookie and hands it back', async () => {
		const c = jar();
		expect(await rememberSet(c as any, ' s2 ')).toEqual({ ok: true, set: SET2 });
		expect(c.set).toHaveBeenCalledWith('bims_arm_set', 's2', expect.objectContaining({ path: '/', httpOnly: true, sameSite: 'lax' }));
	});

	it('says why an empty or unknown Set is refused and sets no cookie', async () => {
		const c = jar();
		expect(await rememberSet(c as any, undefined)).toEqual({ ok: false, status: 400, error: 'Pick A Set' });
		expect(await rememberSet(c as any, 'nope')).toEqual({ ok: false, status: 404, error: 'Set Not Found' });
		expect(c.set).not.toHaveBeenCalled();
	});
});
