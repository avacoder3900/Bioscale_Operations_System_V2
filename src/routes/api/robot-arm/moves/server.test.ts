/**
 * GET /api/robot-arm/moves?set=: one Robot Arm Set's rows by id or number;
 * left out, every row as before. Named server.test.ts so SvelteKit's router ignores it.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	SET2: { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } },
	listArmMoves: vi.fn(async (_o: unknown) => []),
	countArmMoves: vi.fn(async (_o: unknown) => 0),
	syncGpioEvents: vi.fn(async (_o: unknown) => ({ ok: true, rows: 0, warnings: [], error: null }))
}));

vi.mock('$lib/server/api-auth', () => ({ isAgentApiKey: () => true }));
vi.mock('$lib/server/robot-arm-move-log', () => ({
	listArmMoves: h.listArmMoves,
	countArmMoves: h.countArmMoves,
	getArmMoveFrames: vi.fn(),
	getArmMoveInPlay: vi.fn(),
	getArmMoveTrace: vi.fn()
}));
vi.mock('$lib/server/robot-arm-gpio-events', () => ({ syncGpioEvents: h.syncGpioEvents }));
vi.mock('$lib/server/robot-arm-video-events', () => ({ syncVideoEvents: vi.fn(async () => ({ ok: true, rows: 0, error: null })) }));
vi.mock('$lib/server/robot-arm-set', () => ({
	getRobotArmSet: async (ref: { setId?: string; number?: number }) => (ref.setId === 's2' || ref.number === 2 ? h.SET2 : null)
}));

import { GET } from './+server';

const call = (qs: string) => GET({ request: new Request('http://x'), url: new URL(`http://x/api/robot-arm/moves?${qs}`) } as never) as Promise<Response>;

describe('GET /api/robot-arm/moves by Set', () => {
	beforeEach(() => {
		h.listArmMoves.mockClear();
		h.syncGpioEvents.mockClear();
	});

	it('set by id or number reads that Set and its Pi', async () => {
		await call('set=s2&devices=gpio');
		await call('set=2&devices=gpio');
		for (const c of h.listArmMoves.mock.calls) expect(c[0]).toMatchObject({ set: h.SET2 });
		for (const c of h.syncGpioEvents.mock.calls) expect(c[0]).toMatchObject({ set: h.SET2 });
	});

	it('left out: no Set filter, as before', async () => {
		await call('minutes=60');
		expect(h.listArmMoves.mock.calls[0][0]).toMatchObject({ set: undefined });
	});

	it('an unknown Set is a 404', async () => {
		const res = await call('set=9');
		expect(res.status).toBe(404);
		expect(h.listArmMoves).not.toHaveBeenCalled();
	});
});
