import { describe, it, expect, vi, beforeEach } from 'vitest';

// The arm motion lease on the floor (2026-12-11): with floorEnabled() the lease lives in the
// floor's LOCAL database, same ids and rules; Atlas is never touched. Off the floor: Atlas.

const atlas = { updateOne: vi.fn(async () => ({})), findById: vi.fn() };
let onFloor = false;
vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({ RobotArmMotion: atlas }));
vi.mock('./floor/config', () => ({ floorEnabled: () => onFloor }));
vi.mock('./robot-arm-set', () => ({
	setKeysFor: async (set?: { _id: string; legacy?: { leaseId?: string } } | null) => ({ leaseId: set ? (set.legacy?.leaseId ?? `arm:${set._id}`) : 'arm' })
}));

const { claimArmMotion, releaseArmMotion, ArmMotionBusy, _setFloorLeaseStore } = await import('./robot-arm-motion');

type Doc = Record<string, any>;

/** The local collection: an upsert that collides on a live lease throws 11000, as MongoDB does. */
class LeaseColl {
	docs = new Map<string, Doc>();
	writes: Doc[] = [];
	private matches(d: Doc, f: Doc): boolean {
		if (f._id !== undefined && d._id !== f._id) return false;
		if (f.owner !== undefined && d.owner !== f.owner) return false;
		if (f.$or) return (f.$or as Doc[]).some((c) => (c.owner !== undefined ? d.owner === c.owner : d.until <= c.until.$lte));
		return true;
	}
	async updateOne(f: Doc, u: Doc, o: { upsert?: boolean } = {}) {
		this.writes.push(f);
		const d = this.docs.get(f._id);
		if (d && this.matches(d, f)) {
			Object.assign(d, u.$set);
			return { matchedCount: 1, modifiedCount: 1 };
		}
		if (!o.upsert) return { matchedCount: 0, modifiedCount: 0 };
		if (d) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
		this.docs.set(f._id, { _id: f._id, ...u.$set });
		return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
	}
	async findOne(f: Doc) {
		return this.docs.get(f._id) ?? null;
	}
}

let coll: LeaseColl;
let active: Record<string, boolean | null>;

beforeEach(() => {
	onFloor = true;
	coll = new LeaseColl();
	active = {};
	atlas.updateOne.mockClear();
	_setFloorLeaseStore(async () => ({ coll: coll as never, runActive: async (id) => active[id] ?? null }));
});

describe('arm lease on the floor', () => {
	it('claims, refuses a second mover, renews for the same owner and releases, all in the local database', async () => {
		const set2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
		await claimArmMotion({ owner: 'jog:1', label: 'Jog', username: 'alice', ttlMs: 15_000, set: null });
		await expect(claimArmMotion({ owner: 'play:2', label: 'Playing', username: 'bob', ttlMs: 30_000, set: null })).rejects.toThrow(/the arm is busy \(Jog, alice\)/);
		await expect(claimArmMotion({ owner: 'play:2', label: 'Playing', username: 'bob', ttlMs: 30_000, set: null })).rejects.toBeInstanceOf(ArmMotionBusy);
		await claimArmMotion({ owner: 'jog:1', label: 'Jog', username: 'alice', ttlMs: 15_000, set: null });
		await claimArmMotion({ owner: 'play:3', label: 'Playing', ttlMs: 30_000, set: set2 });
		expect([...coll.docs.keys()].sort()).toEqual(['arm', 'arm:s2']);
		await releaseArmMotion('jog:1', 0, null);
		await claimArmMotion({ owner: 'play:2', label: 'Playing', username: 'bob', ttlMs: 30_000, set: null });
		expect(coll.docs.get('arm')!.owner).toBe('play:2');
		expect(atlas.updateOne).not.toHaveBeenCalled();
	});

	it("takes over a step run's lease only once the run is no longer active on the floor", async () => {
		await claimArmMotion({ owner: 'step-program:r1', label: 'Step Program Run', ttlMs: 30 * 60_000, set: null });
		active.r1 = true;
		await expect(claimArmMotion({ owner: 'jog:1', label: 'Jog', ttlMs: 15_000, set: null })).rejects.toBeInstanceOf(ArmMotionBusy);
		active.r1 = null; // mirror not ready: honoured
		await expect(claimArmMotion({ owner: 'jog:1', label: 'Jog', ttlMs: 15_000, set: null })).rejects.toBeInstanceOf(ArmMotionBusy);
		active.r1 = false;
		await claimArmMotion({ owner: 'jog:1', label: 'Jog', ttlMs: 15_000, set: null });
		expect(coll.docs.get('arm')!.owner).toBe('jog:1');
	});

	it('a local database that is not up refuses the claim; release never throws', async () => {
		_setFloorLeaseStore(async () => {
			throw new Error('Floor Database Not Ready');
		});
		await expect(claimArmMotion({ owner: 'jog:1', label: 'Jog', ttlMs: 15_000, set: null })).rejects.toThrow('Floor Database Not Ready');
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		await expect(releaseArmMotion('jog:1', 0, null)).resolves.toBeUndefined();
		err.mockRestore();
		expect(atlas.updateOne).not.toHaveBeenCalled();
	});
});

describe('arm lease off the floor', () => {
	it('is the Atlas lease, as before', async () => {
		onFloor = false;
		await claimArmMotion({ owner: 'jog:1', label: 'Jog', ttlMs: 15_000, set: null });
		await releaseArmMotion('jog:1', 0, null);
		expect(atlas.updateOne).toHaveBeenCalledTimes(2);
		expect(coll.writes).toEqual([]);
	});
});
