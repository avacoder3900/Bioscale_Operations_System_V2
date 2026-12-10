import { describe, it, expect, vi, beforeEach } from 'vitest';

// The Movement Log's server reads take the picked Robot Arm Set (Step 7): every device page and the
// window counts carry the Set's filter; with no Set they are unchanged.

const finds: Record<string, unknown>[] = [];
const matches: unknown[] = [];

vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({
	RobotArmMove: {
		find: (q: Record<string, unknown>) => {
			finds.push(q);
			const chain = { sort: () => chain, limit: () => chain, select: () => chain, lean: async () => [] };
			return chain;
		},
		aggregate: async (pipeline: { $match?: unknown }[]) => {
			matches.push(pipeline[0]?.$match);
			return [];
		}
	}
}));

const { listMovePages, countMoveBuckets } = await import('./robot-arm-move-pages');

const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' } };
const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
const has = (q: unknown, needle: unknown) => JSON.stringify(q).includes(JSON.stringify(needle).slice(1, -1));

describe('Movement Log pages per Set', () => {
	beforeEach(() => {
		finds.length = 0;
		matches.length = 0;
	});

	it('every device page of Set 2 asks for setId s2 only', async () => {
		await listMovePages({ sinceMinutes: 60, cap: 100, set: SET2 });
		expect(finds.length).toBeGreaterThan(1);
		for (const q of finds) {
			expect(has(q, { setId: 's2' })).toBe(true);
			expect(has(q, { setId: null })).toBe(false);
		}
	});

	it("Set 1's pages also take the unstamped rows of the arm and its Opentron", async () => {
		await listMovePages({ sinceMinutes: 60, cap: 100, set: SET1 });
		for (const q of finds) {
			expect(has(q, { setId: 's1' })).toBe(true);
			expect(has(q, { 'robot._id': { $in: [null, 'b07'] } })).toBe(true);
		}
	});

	it('Load More keeps the Set beside each cursor', async () => {
		await listMovePages({ sinceMinutes: null, cap: 50, set: SET2, cursors: [{ device: 'gpio', at: new Date('2026-12-10T10:00:00Z'), ids: [] }] });
		expect(finds).toHaveLength(1);
		expect(has(finds[0], { device: 'gpio' })).toBe(true);
		expect(has(finds[0], { setId: 's2' })).toBe(true);
	});

	it('no Set: the queries are the ones from before', async () => {
		await listMovePages({ sinceMinutes: 60, cap: 100 });
		await listMovePages({ sinceMinutes: 60, cap: 100, set: null });
		for (const q of finds) expect(JSON.stringify(q)).not.toContain('setId');
	});

	it('the window counts take the Set too', async () => {
		await countMoveBuckets(60, SET2);
		await countMoveBuckets(null, SET2);
		await countMoveBuckets(60);
		expect(has(matches[0], { setId: 's2' })).toBe(true);
		expect(JSON.stringify(matches[0])).toContain('"at"');
		expect(matches[1]).toEqual({ setId: 's2' });
		expect(JSON.stringify(matches[2])).not.toContain('setId');
	});
});
