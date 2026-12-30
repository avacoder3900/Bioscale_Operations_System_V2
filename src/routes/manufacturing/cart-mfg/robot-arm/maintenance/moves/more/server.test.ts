/**
 * Movement Log Load More: the route reads the cursors and hands them on.
 * No DB: permissions and the page reader are mocked. Named server.test.ts so
 * SvelteKit's router ignores it.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { requirePermission, listMovePages, selectedRobotArmSet, SET1 } = vi.hoisted(() => {
	const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' } };
	return {
		SET1,
		requirePermission: vi.fn(),
		listMovePages: vi.fn(async () => ({ moves: [{ _id: 'm1' }], pages: [] })),
		// The picked Set from the cookie: Set 2 when the cookie says so, else the default Set.
		selectedRobotArmSet: vi.fn(async (cookies: { get(n: string): string | undefined }) =>
			cookies.get('bims_arm_set') === 's2' ? { ...SET1, _id: 's2', number: 2, name: 'Set 2' } : SET1
		)
	};
});
vi.mock('$lib/server/permissions', () => ({ requirePermission }));
vi.mock('$lib/server/robot-arm-move-pages', () => ({ listMovePages }));
vi.mock('$lib/server/robot-arm-set', () => ({ selectedRobotArmSet }));

import { GET } from './+server';

const cookiesOf = (picked?: string) => ({ get: (n: string) => (n === 'bims_arm_set' ? picked : undefined) });
const call = (qs: string, user: unknown = { _id: 'u1', username: 'u' }, picked?: string) =>
	GET({ locals: { user }, url: new URL(`http://x/more?${qs}`), cookies: cookiesOf(picked) } as never) as Promise<Response>;

describe('GET more', () => {
	beforeEach(() => {
		listMovePages.mockClear();
		requirePermission.mockClear();
	});

	it('needs a user and manufacturing:read', async () => {
		await expect(call('', null)).rejects.toMatchObject({ status: 401 });
		await call('c=[]');
		expect(requirePermission).toHaveBeenCalledWith(expect.anything(), 'manufacturing:read');
	});

	it('no cursor left: nothing read', async () => {
		const res = await call('c=[]');
		expect(await res.json()).toEqual({ moves: [], pages: [] });
		expect(listMovePages).not.toHaveBeenCalled();
	});

	it('passes each device cursor, the window and the per-device cap', async () => {
		const c = JSON.stringify([{ d: 'arm', at: '2026-12-10T10:40:00.000Z', ids: ['x1'] }]);
		const res = await call(`minutes=60&n=250&c=${encodeURIComponent(c)}`);
		expect(await res.json()).toEqual({ moves: [{ _id: 'm1' }], pages: [] });
		expect(listMovePages).toHaveBeenCalledWith({
			sinceMinutes: 60,
			cap: 250,
			cursors: [{ device: 'arm', at: new Date('2026-12-10T10:40:00.000Z'), ids: ['x1'] }],
			set: SET1
		});
	});

	it('all time and the default cap', async () => {
		const c = JSON.stringify([{ d: 'ot2', at: '2026-12-10T10:40:00.000Z', ids: [] }]);
		await call(`minutes=0&c=${encodeURIComponent(c)}`);
		expect(listMovePages).toHaveBeenCalledWith(expect.objectContaining({ sinceMinutes: null, cap: 100 }));
	});

	it('reads older rows of the Set picked on the arm pages', async () => {
		const c = JSON.stringify([{ d: 'gpio', at: '2026-12-10T10:40:00.000Z', ids: [] }]);
		await call(`c=${encodeURIComponent(c)}`, undefined, 's2');
		expect(listMovePages).toHaveBeenCalledWith(expect.objectContaining({ set: expect.objectContaining({ _id: 's2' }) }));
	});
});
