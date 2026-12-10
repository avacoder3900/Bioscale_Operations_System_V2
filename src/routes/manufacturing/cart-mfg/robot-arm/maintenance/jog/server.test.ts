/**
 * Maintenance Jog per Robot Arm Set (2026-12-10): the picked Set's arm, under
 * that Set's motion lease, released after the jog. Named server.test.ts so
 * SvelteKit's router ignores it.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
	class ArmMotionBusy extends Error {}
	return {
		ArmMotionBusy,
		jogs: [] as string[],
		claims: [] as { owner: string; set?: unknown }[],
		releases: [] as { owner: string; set?: unknown }[],
		busy: false,
		SET2: { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } }
	};
});

vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/permissions', () => ({ requirePermission: vi.fn() }));
vi.mock('$lib/server/robot-arm-set', () => ({
	selectedRobotArmSet: async (cookies: { get(n: string): string | undefined }) => (cookies.get('bims_arm_set') === 's2' ? h.SET2 : null)
}));
vi.mock('$lib/server/robot-arm-client', () => ({
	armClientFor: (set?: { _id: string }) => ({
		jogJoint: async (sid: number, delta: number) => {
			h.jogs.push(`${set?._id ?? 'default'}:${sid}:${delta}`);
			return { goal: 2000 + delta };
		},
		getActive: async () => ({ active: null })
	})
}));
vi.mock('$lib/server/robot-arm-motion', () => ({
	ArmMotionBusy: h.ArmMotionBusy,
	claimArmMotion: async (c: { owner: string; set?: unknown }) => {
		if (h.busy) throw new h.ArmMotionBusy('the arm is busy (Return Home, sam)');
		h.claims.push({ owner: c.owner, set: c.set });
	},
	releaseArmMotion: async (owner: string, _l: number, set?: unknown) => h.releases.push({ owner, set })
}));

import { actions } from './+page.server';

const jog = (picked?: string) => {
	const fd = new FormData();
	fd.set('sid', '2');
	fd.set('delta_steps', '10');
	return (actions.jogJoint as (e: unknown) => Promise<unknown>)({
		request: new Request('http://x', { method: 'POST', body: fd }),
		locals: { user: { _id: 'u1', username: 'alex' } },
		cookies: { get: (n: string) => (n === 'bims_arm_set' ? picked : undefined) }
	});
};

describe('jogJoint per Set', () => {
	beforeEach(() => {
		h.jogs.length = 0;
		h.claims.length = 0;
		h.releases.length = 0;
		h.busy = false;
	});

	it("jogs the picked Set's arm under its lease and releases it", async () => {
		const r = await jog('s2');
		expect(r).toMatchObject({ success: 'J2 +10 → 2010' });
		expect(h.jogs).toEqual(['s2:2:10']);
		expect(h.claims).toEqual([{ owner: expect.stringMatching(/^jog:/), set: h.SET2 }]);
		expect(h.releases).toEqual([{ owner: h.claims[0].owner, set: h.SET2 }]);
	});

	it('no Set row: the default arm and lease, as before', async () => {
		await jog();
		expect(h.jogs).toEqual(['default:2:10']);
		expect(h.claims[0].set).toBeUndefined();
	});

	it('another mover holds the lease: refused, nothing moves', async () => {
		h.busy = true;
		const r = (await jog('s2')) as { status: number };
		expect(r.status).toBe(409);
		expect(h.jogs).toEqual([]);
	});
});
