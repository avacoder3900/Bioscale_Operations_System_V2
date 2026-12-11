import { describe, it, expect, vi, beforeEach } from 'vitest';

// AprilTags and tag calibrations per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): new
// rows carry the Set, tag IDs only clash within a Set, reads are scoped to the
// Set (Set 1 also reads rows from before Sets), and Return Home claims the
// Set's own lease and talks to the Set's Pi.

const { SET1, SET2, db, calls } = vi.hoisted(() => ({
	SET1: {
		_id: 'set1',
		number: 1,
		name: 'Robot 3 B07 Set',
		opentron: { robotId: 'b07' },
		armPi: { deviceId: 'robot-arm-pi' },
		legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
	},
	SET2: { _id: 'set2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } },
	db: {
		tags: [] as Record<string, any>[],
		createdTags: [] as Record<string, any>[],
		calQueries: [] as Record<string, any>[],
		calUpdates: [] as Record<string, any>[],
		archivedFilters: [] as Record<string, any>[]
	},
	calls: { claims: [] as unknown[], releases: [] as unknown[], clients: [] as unknown[] }
}));

/** Minimal Mongo matching for the filters this module builds. */
function matches(row: Record<string, any>, q: Record<string, any>): boolean {
	for (const [k, want] of Object.entries(q)) {
		const have = row[k] ?? null;
		if (want && typeof want === 'object' && '$in' in want) {
			if (!(want.$in as unknown[]).includes(have)) return false;
		} else if (want && typeof want === 'object' && '$ne' in want) {
			if (have === want.$ne) return false;
		} else if (want && typeof want === 'object' && '$regex' in want) {
			if (!new RegExp(want.$regex, want.$options).test(String(have))) return false;
		} else if (have !== (want ?? null)) return false;
	}
	return true;
}

vi.mock('sharp', () => ({ default: () => ({}) }));
vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: { create: async () => {} }, generateId: () => 'new-id' }));
vi.mock('$lib/server/db/models', () => {
	const chain = (rows: unknown[]) => {
		const c = { sort: () => c, select: () => c, lean: async () => rows };
		return c;
	};
	return {
		RobotArmTag: {
			find: (q: Record<string, any>) => chain(db.tags.filter((t) => matches(t, q))),
			findOne: (q: Record<string, any>) => {
				const hit = db.tags.find((t) => matches(t, q)) ?? null;
				const c = { select: () => c, lean: async () => hit };
				return c;
			},
			create: async (doc: Record<string, any>) => {
				db.createdTags.push(doc);
				db.tags.push(doc);
			}
		},
		RobotArmTagCalibration: {
			find: (q: Record<string, any>) => {
				db.calQueries.push(q);
				return chain([]);
			},
			findOne: (q: Record<string, any>) => {
				db.calQueries.push(q);
				return chain(null as never);
			},
			updateOne: async (q: Record<string, any>) => {
				db.calUpdates.push(q);
				return { modifiedCount: 0 };
			}
		}
	};
});
vi.mock('$lib/server/robot-arm-archive', () => ({
	archiveSuperseded: async () => [],
	listArchived: async (_kind: string, filter: Record<string, any>) => {
		db.archivedFilters.push(filter);
		return [];
	},
	tagCalibrationMeta: () => ({})
}));
vi.mock('./robot-arm-client', () => ({
	armClientFor: (set: unknown) => {
		calls.clients.push(set);
		return { getActive: async () => ({ active: null }) };
	}
}));
vi.mock('./robot-arm-change-log', () => ({ logArmChange: async () => {} }));
vi.mock('./robot-arm-motion', () => ({
	claimArmMotion: async (c: { set?: unknown }) => calls.claims.push(c.set),
	releaseArmMotion: async (_owner: string, _linger: number, set: unknown) => calls.releases.push(set)
}));
vi.mock('./robot-arm-home', () => ({ getHome: async () => ({ source: 'none', positions: null }), positionsToSteps: () => ({}) }));
vi.mock('./robot-arm-set', () => ({ resolveSet: async (set?: unknown) => (set === undefined ? SET1 : set) }));

const { listTags, createTag, loadCalibrations, retireCalibration, returnToHome, checkHome } = await import('./robot-arm-vision');
const user = { _id: 'u1', username: 'alejandro' };

beforeEach(() => {
	db.tags = [
		{ _id: 't-old', tagId: 3, name: 'Base', role: 'arm', sizeMm: 30, archivedAt: null },
		{ _id: 't-2', setId: 'set2', tagId: 7, name: 'Wrist', role: 'arm', sizeMm: 30, archivedAt: null }
	];
	db.createdTags.length = 0;
	db.calQueries.length = 0;
	db.calUpdates.length = 0;
	db.archivedFilters.length = 0;
	calls.claims.length = 0;
	calls.releases.length = 0;
	calls.clients.length = 0;
});

describe('tag registry per Set', () => {
	it("Set 1 lists its tags from before Sets; Set 2 only its own", async () => {
		expect((await listTags(SET1 as never)).map((t) => t._id)).toEqual(['t-old']);
		expect((await listTags(SET2 as never)).map((t) => t._id)).toEqual(['t-2']);
		expect((await listTags(null)).map((t) => t._id)).toEqual(['t-old', 't-2']);
	});

	it("a tag ID used on Set 1 is free on Set 2, and the new tag carries Set 2", async () => {
		await createTag(user, { tagId: 3, role: 'arm', name: 'Base' }, SET2 as never);
		expect(db.createdTags[0]).toMatchObject({ setId: 'set2', tagId: 3, name: 'Base' });
	});

	it('a tag ID still clashes within one Set', async () => {
		await expect(createTag(user, { tagId: 3, role: 'arm', name: 'Elbow' }, SET1 as never)).rejects.toThrow(/already registered/);
		await expect(createTag(user, { tagId: 7, role: 'fixed', name: 'Deck' }, SET2 as never)).rejects.toThrow(/already registered/);
	});
});

describe('calibrations per Set', () => {
	it('lists the active calibrations and the trash history of the Set only', async () => {
		await loadCalibrations(SET2 as never);
		expect(db.calQueries[0]).toMatchObject({ status: 'active', setId: 'set2' });
		expect(db.archivedFilters[0]).toEqual({ setId: 'set2' });
		await loadCalibrations();
		expect(db.calQueries[1]).toMatchObject({ setId: { $in: ['set1', null] } });
	});

	it("retiring is scoped to the Set, so Set 2 cannot retire Set 1's calibration", async () => {
		expect(await retireCalibration(user, 'c1', SET2 as never)).toBe(false);
		expect(db.calUpdates[0]).toMatchObject({ _id: 'c1', status: 'active', setId: 'set2' });
	});

	it("the home check looks for the Set's own calibration", async () => {
		await expect(checkHome(user, { set: SET2 as never })).rejects.toThrow(/no vision calibration/);
		expect(db.calQueries[0]).toMatchObject({ status: 'active', setId: 'set2' });
	});
});

describe('Return Home per Set', () => {
	it("claims and releases the Set's own lease", async () => {
		await expect(returnToHome(user, { set: SET2 as never, runId: 'r1' })).rejects.toThrow(/no vision calibration/);
		expect(calls.claims).toEqual([SET2]);
		expect(calls.releases).toEqual([SET2]);
	});

	it('left out = the default Set, as before', async () => {
		await expect(returnToHome(user, { runId: 'r1' })).rejects.toThrow();
		expect(calls.claims).toEqual([undefined]);
		expect(calls.releases).toEqual([undefined]);
	});
});
