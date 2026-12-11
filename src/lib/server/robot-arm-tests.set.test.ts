import { describe, it, expect, vi, beforeEach } from 'vitest';

// Maintenance Tests per Robot Arm Set (2026-12-10): the picked Set's Pi, its motion lease while a test
// moves the arm, its setId on the logged run. Home, tag calibrations and camera presets are the Set's
// own (2026-12-11), so those tests run on every Set too.

const h = vi.hoisted(() => {
	const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' }, legacy: { settingsId: 'default', leaseId: 'arm' } };
	const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
	const moved: { client: string; sid: number; goal: number }[] = [];
	const goals = new Map<string, Map<number, number>>();
	const client = (key: string) => ({
		key,
		listServosRetry: async () =>
			[1, 2, 3, 4, 5, 6].map((id) => ({ id, position: goals.get(key)?.get(id) ?? 2000, temperature: 30, voltage: 12, load: 0, torque: true })),
		moveJoint: async (sid: number, goal: number) => {
			moved.push({ client: key, sid, goal });
			if (!goals.has(key)) goals.set(key, new Map());
			goals.get(key)!.set(sid, goal);
		},
		getActive: async () => ({ active: null })
	});
	return {
		SET1,
		SET2,
		moved,
		goals,
		client,
		claims: [] as { owner: string; set?: unknown }[],
		releases: [] as { owner: string; set?: unknown }[],
		created: [] as Record<string, unknown>[],
		changes: [] as { opts: unknown }[],
		calQueries: [] as Record<string, unknown>[],
		presetQueries: [] as Record<string, unknown>[],
		returnToHome: vi.fn(async () => ({ home: { verdict: 'home', residualMax: 3 }, residuals: [], clawClosed: true, message: '' })),
		checkHome: vi.fn(async () => ({ home: { verdict: 'home', residualMax: 3 }, residuals: [], vision: null, warnings: [], message: '' }))
	};
});

vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({
	RobotArmTestRun: { create: async (doc: Record<string, unknown>) => h.created.push(doc) },
	RobotArmUnitRun: {},
	ArmWaxFillSettings: {},
	RobotArmCameraPreset: {
		findOne: (f: Record<string, unknown>) => {
			h.presetQueries.push(f);
			return { sort: () => ({ lean: async () => null }) };
		}
	},
	RobotArmEndpoint: {},
	RobotArmTagCalibration: {
		findOne: (f: Record<string, unknown>) => {
			h.calQueries.push(f);
			return { sort: () => ({ select: () => ({ lean: async () => null }) }) };
		}
	}
}));
vi.mock('./robot-arm-set-data', () => ({
	setDataFilterFor: async (set?: { _id: string; number: number } | null) => {
		const s = set === undefined ? h.SET1 : set;
		if (!s) return {};
		return s.number === 1 ? { setId: { $in: [s._id, null] } } : { setId: s._id };
	}
}));
vi.mock('./robot-arm-set', () => ({
	getRobotArmSet: async () => h.SET1,
	setKeys: () => ({ settingsId: 'default' }),
	setStamp: async () => ({ setId: 's1' })
}));
vi.mock('./robot-arm-client', () => ({
	armClientFor: (set?: { _id: string } | null) => h.client(set === undefined ? 'default' : (set?._id ?? 'none')),
	armTarget: () => ({ funnelUrl: null, endpointId: 'tunnel' })
}));
vi.mock('./robot-arm-motion', () => ({
	claimArmMotion: async (c: { owner: string; set?: unknown }) => h.claims.push({ owner: c.owner, set: c.set }),
	releaseArmMotion: async (owner: string, _linger: number, set?: unknown) => h.releases.push({ owner, set })
}));
vi.mock('./robot-arm-animation', () => ({
	requireIdle: async () => {},
	requireCool: () => [],
	readArm: async (client: ReturnType<typeof h.client>) => {
		const list = await client.listServosRetry();
		return { positions: list.map((s) => s.position), temps: list.map((s) => s.temperature), torqueOn: true, servos: list };
	}
}));
vi.mock('./robot-arm-vision', () => ({ returnToHome: h.returnToHome, checkHome: h.checkHome }));
vi.mock('./robot-arm-change-log', () => ({
	logArmChange: async (_u: unknown, _e: unknown, opts: unknown) => h.changes.push({ opts }),
	lastLoggedValue: async () => null
}));

const { runArmTest } = await import('./robot-arm-tests');
const user = { _id: 'u1', username: 'alex' };

describe('runArmTest per Set', () => {
	beforeEach(() => {
		h.moved.length = 0;
		h.goals.clear();
		h.claims.length = 0;
		h.releases.length = 0;
		h.created.length = 0;
		h.changes.length = 0;
		h.calQueries.length = 0;
		h.presetQueries.length = 0;
		h.returnToHome.mockClear();
		h.checkHome.mockClear();
	});

	it("moves Set 2's arm under Set 2's lease and logs the run as Set 2's", async () => {
		const r = await runArmTest(user, 'test.gripper', h.SET2);
		expect(r.status).toBe('pass');
		expect(h.moved.length).toBeGreaterThan(0);
		expect(h.moved.every((m) => m.client === 's2')).toBe(true);
		expect(h.claims).toEqual([{ owner: expect.stringMatching(/^arm-test:/), set: h.SET2 }]);
		expect(h.releases).toEqual([{ owner: h.claims[0].owner, set: h.SET2 }]);
		expect(h.created[0]).toMatchObject({ setId: 's2', key: 'test.gripper' });
		expect(h.changes[0].opts).toEqual({ set: h.SET2 });
	});

	it('the picked Set 1 is tested through its own client and stamped s1', async () => {
		await runArmTest(user, 'test.bus_echo', h.SET1);
		expect(h.created[0]).toMatchObject({ setId: 's1', status: 'pass' });
		expect(h.claims).toEqual([]);
	});

	it("Return Home runs on Set 2: Set 2's arm moves off home and Set 2's Return Home brings it back", async () => {
		const r = await runArmTest(user, 'test.return_to_home', h.SET2);
		expect(r.status).toBe('pass');
		expect(h.moved.every((m) => m.client === 's2')).toBe(true);
		expect(h.returnToHome).toHaveBeenCalledWith(user, expect.objectContaining({ set: h.SET2 }));
	});

	it('Return Home on Set 1, picked or left out', async () => {
		await runArmTest(user, 'test.return_to_home', h.SET1);
		await runArmTest(user, 'test.return_to_home');
		expect(h.returnToHome.mock.calls.map((c) => (c as unknown as [unknown, { set?: unknown }])[1].set)).toEqual([h.SET1, undefined]);
	});

	it("Home Check is the Set's own", async () => {
		await runArmTest(user, 'test.home_check', h.SET2);
		expect(h.checkHome).toHaveBeenCalledWith(user, { kind: 'check', set: h.SET2 });
	});

	it("depth and camera preset tests read the Set's own rows; Set 1 also those without setId", async () => {
		await runArmTest(user, 'test.depth_sanity', h.SET2);
		await runArmTest(user, 'test.depth_sanity', h.SET1);
		await runArmTest(user, 'test.camera_preset_readback', h.SET2);
		await runArmTest(user, 'test.camera_preset_readback', h.SET1);
		expect(h.calQueries).toEqual([
			{ status: 'active', setId: 's2' },
			{ status: 'active', setId: { $in: ['s1', null] } }
		]);
		expect(h.presetQueries.map((q) => q.setId)).toEqual(['s2', { $in: ['s1', null] }]);
		// Nothing calibrated or applied yet on either: skipped, not "Not Kept Per Set".
		expect(h.created.map((c) => c.status)).toEqual(['skipped', 'skipped', 'skipped', 'skipped']);
	});

	it('left out: the default client, the default lease, the default stamp', async () => {
		await runArmTest(user, 'test.gripper');
		expect(h.moved.every((m) => m.client === 'default')).toBe(true);
		expect(h.claims[0].set).toBeUndefined();
		expect(h.created[0]).toMatchObject({ setId: 's1' });
	});
});
