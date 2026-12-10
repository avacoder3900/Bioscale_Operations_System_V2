import { describe, it, expect, vi } from 'vitest';

// One arm lease per Robot Arm Set: Set 1 (and no Set row) keep 'arm', Set N uses 'arm:<id>'.

const updates: Record<string, unknown>[] = [];
vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({
	RobotArmMotion: {
		updateOne: async (filter: Record<string, unknown>) => {
			updates.push(filter);
			return {};
		}
	}
}));
const SET1 = vi.hoisted(() => ({ _id: 's1', number: 1, name: 'Set 1', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' }, legacy: { leaseId: 'arm' } }));
vi.mock('./robot-arm-set', () => ({
	setKeysFor: async (set?: { _id: string; legacy?: { leaseId?: string } } | null) => {
		const s = set === undefined ? SET1 : set;
		return { leaseId: s ? (s.legacy?.leaseId ?? `arm:${s._id}`) : 'arm' };
	}
}));

const { claimArmMotion, releaseArmMotion } = await import('./robot-arm-motion');

describe('arm lease per Set', () => {
	it("claims and releases the default Set's 'arm', no Set's 'arm', and Set 2's own", async () => {
		const set2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
		await claimArmMotion({ owner: 'o', label: 'x', ttlMs: 1000 });
		await claimArmMotion({ owner: 'o', label: 'x', ttlMs: 1000, set: null });
		await claimArmMotion({ owner: 'o', label: 'x', ttlMs: 1000, set: set2 });
		await releaseArmMotion('o', 0, set2);
		await releaseArmMotion('o');
		expect(updates.map((u) => u._id)).toEqual(['arm', 'arm', 'arm:s2', 'arm:s2', 'arm']);
	});
});
