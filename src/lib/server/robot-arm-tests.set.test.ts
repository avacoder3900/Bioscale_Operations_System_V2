import { describe, it, expect, vi, beforeEach } from 'vitest';

// Maintenance Tests per Robot Arm Set (2026-12-10): the picked Set's Pi, its motion lease while a test
// moves the arm, its setId on the logged run; tests on data not yet kept per Set run on the default Set only.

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
		returnToHome: vi.fn(async () => ({ home: { verdict: 'home', residualMax: 3 }, residuals: [], clawClosed: true, message: '' }))
	};
});

vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({
	RobotArmTestRun: { create: async (doc: Record<string, unknown>) => h.created.push(doc) },
	RobotArmUnitRun: {},
	ArmWaxFillSettings: {},
	RobotArmCameraPreset: {},
	RobotArmEndpoint: {},
	RobotArmTagCalibration: {}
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
vi.mock('./robot-arm-vision', () => ({ returnToHome: h.returnToHome, checkHome: vi.fn() }));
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
		h.returnToHome.mockClear();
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

	it('Return Home is skipped on Set 2: Home is not kept per Set yet, so nothing moves', async () => {
		const r = await runArmTest(user, 'test.return_to_home', h.SET2);
		expect(r.status).toBe('skipped');
		expect(h.returnToHome).not.toHaveBeenCalled();
		expect(h.moved).toEqual([]);
	});

	it('Return Home runs on the default Set, picked or left out', async () => {
		await runArmTest(user, 'test.return_to_home', h.SET1);
		await runArmTest(user, 'test.return_to_home');
		expect(h.returnToHome).toHaveBeenCalledTimes(2);
	});

	it('left out: the default client, the default lease, the default stamp', async () => {
		await runArmTest(user, 'test.gripper');
		expect(h.moved.every((m) => m.client === 'default')).toBe(true);
		expect(h.claims[0].set).toBeUndefined();
		expect(h.created[0]).toMatchObject({ setId: 's1' });
	});
});
