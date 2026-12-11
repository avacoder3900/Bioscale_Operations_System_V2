import { describe, it, expect, vi, beforeEach } from 'vitest';

// Verified runs per Robot Arm Set (2026-12-11): a run starts on the picked Set's arm,
// is stamped with that Set, and Next and Stop go to the run's own Set's arm and
// lease. Reads filter by Set; Set 1 also reads rows without setId.

const h = vi.hoisted(() => {
	const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' }, legacy: { leaseId: 'arm' } };
	const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };
	/** A Mongoose query stand-in: chainable, `lean()` resolves to `value`. */
	const q = (value: unknown) => {
		const chain: Record<string, unknown> = {};
		for (const k of ['select', 'sort', 'limit']) chain[k] = () => chain;
		chain.lean = async () => value;
		return chain;
	};
	return {
		SET1,
		SET2,
		q,
		/** What getRobotArmSet answers for { setId }; a missing id = the lookup failed. */
		setsById: new Map<string, unknown>(),
		runDoc: null as Record<string, unknown> | null,
		runQueries: [] as Record<string, unknown>[],
		created: [] as Record<string, unknown>[],
		calQueries: [] as Record<string, unknown>[],
		calls: [] as { fn: string; set: unknown }[],
		clientCalls: [] as { set: unknown; method: string }[],
		played: [] as { set: unknown }[]
	};
});

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: { create: async () => {} }, generateId: () => 'run-new' }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmPose: { find: () => h.q([{ _id: 'p1', positions: [2000, 2000, 2000, 2000, 2000, 2000] }]), findOne: () => h.q(null) },
	RobotArmPoseCalibration: {
		find: (filter: Record<string, unknown>) => {
			h.calQueries.push(filter);
			return h.q([
				{ _id: 'c1', poseId: 'p1', poseName: 'P1', cameraName: 'external', status: 'active', capturedAt: new Date(), goals: [2000, 2000, 2000, 2000, 2000, 2000], tags: [] }
			]);
		},
		findById: () => h.q(null)
	},
	RobotArmVerifiedRun: {
		findOne: (filter: Record<string, unknown>) => {
			h.runQueries.push(filter);
			// The "still running" check finds nothing; a read by id finds the run.
			return h.q('_id' in filter ? (h.runDoc ?? h.created[0] ?? null) : null);
		},
		create: async (doc: Record<string, unknown>) => {
			h.created.push(doc);
			return doc;
		},
		updateOne: async () => ({ modifiedCount: 1 })
	}
}));
vi.mock('$lib/server/robot-arm-archive', () => ({ archiveSuperseded: async () => {} }));
vi.mock('$lib/server/robot-arm-set', () => ({
	getRobotArmSet: async (ref: { setId?: string } = {}) => (ref.setId ? (h.setsById.get(ref.setId) ?? null) : h.SET1),
	setStamp: async () => ({ setId: 's1' })
}));
vi.mock('$lib/server/robot-arm-set-data', () => ({ setR2KeyForId: async (_id: unknown, key: string) => key }));
vi.mock('./robot-arm-client', () => ({
	armClientFor: (set: unknown) => ({
		getActive: async () => {
			h.clientCalls.push({ set, method: 'getActive' });
			return { active: null };
		},
		stop: async () => {
			h.clientCalls.push({ set, method: 'stop' });
			return { stopped_run_id: 'pi-run' };
		}
	})
}));
vi.mock('./robot-arm-vision', () => ({
	detectTags: vi.fn(),
	listTags: async () => [],
	readServos: async () => ({ steps: {} }),
	thumbnail: async () => null,
	CALIBRATION_FRAMES: 1,
	CHECK_FRAMES: 1,
	CALIBRATION_AVERAGE: 1,
	CHECK_AVERAGE: 1,
	CALIBRATION_FRAMES_NO_STACK: 1,
	CHECK_FRAMES_NO_STACK: 1
}));
vi.mock('./robot-arm-animation', () => {
	class AnimateError extends Error {
		constructor(
			message: string,
			readonly status = 400
		) {
			super(message);
		}
	}
	return {
		AnimateError,
		poseSummary: (d: { _id: string; name?: string; positions?: number[] }) => ({ _id: d._id, name: d.name ?? 'P', positions: d.positions ?? [] }),
		resolveKeyframes: () => [],
		requireCool: () => [],
		requireIdle: async (set: unknown) => h.calls.push({ fn: 'requireIdle', set }),
		readArm: async (set: unknown) => {
			h.calls.push({ fn: 'readArm', set });
			return { positions: [2000, 2000, 2000, 2000, 2000, 2000], temps: [], torqueOn: true, servos: [] };
		},
		torqueBackOn: async (set: unknown) => {
			h.calls.push({ fn: 'torqueBackOn', set });
			return { ok: true, error: null };
		},
		resolveMoveSet: async (id: string, set: unknown) => {
			h.calls.push({ fn: 'resolveMoveSet', set });
			return {
				summary: { name: 'Grab', rateHz: 30 },
				keyframes: [{ poseId: 'p1', name: 'P1', positions: [2000, 2000, 2000, 2000, 2000, 2000], holdS: 0, durationS: 1, easing: 'ease', verify: true }]
			};
		},
		resolveSequence: vi.fn(),
		writeAndPlay: async (_u: unknown, o: { set?: unknown }) => {
			h.played.push({ set: o.set });
			return { runId: 'pi-run', durationS: 1, leadInS: 0, frames: 30, warnings: [] };
		}
	};
});

const { startVerifiedRun, verifiedRunNext, stopVerifiedRun, getVerifiedRun, listPoseCalibrations, setOfVerifiedRun } = await import('./robot-arm-verified');
const user = { _id: 'u1', username: 'alex' };
const runOf = (setId: string | null, phase = 'play') => ({
	_id: 'r1',
	...(setId ? { setId } : {}),
	kind: 'move_set',
	sourceId: 'ms1',
	name: 'Grab',
	cameraName: 'external',
	status: 'running',
	startedAt: new Date(),
	rateHz: 30,
	steps: [{ index: 0, poseId: 'p1', name: 'P1', positions: [2000, 2000, 2000, 2000, 2000, 2000], holdS: 0, durationS: 1, easing: 'ease', verify: true, calibrationId: 'c1' }],
	chunks: [{ from: 0, to: 0, verifyStep: 0 }],
	cursor: { chunk: 0, phase },
	plays: [],
	results: []
});

beforeEach(() => {
	h.setsById.clear();
	h.setsById.set('s1', h.SET1);
	h.setsById.set('s2', h.SET2);
	h.runDoc = null;
	for (const a of [h.runQueries, h.created, h.calQueries, h.calls, h.clientCalls, h.played]) a.length = 0;
});

describe('starting a verified run', () => {
	it("Set 2: Set 2's move set, references and arm; the run is stamped s2", async () => {
		await startVerifiedRun(user, { kind: 'move_set', id: 'ms1', cameraName: 'external', set: h.SET2 as never });
		expect(h.runQueries[0]).toEqual({ status: 'running', setId: 's2' });
		expect(h.calls.filter((c) => c.fn === 'resolveMoveSet' || c.fn === 'requireIdle').map((c) => c.set)).toEqual([h.SET2, h.SET2]);
		expect(h.calQueries[0]).toMatchObject({ status: 'active', setId: 's2' });
		expect(h.created[0]).toMatchObject({ _id: 'run-new', setId: 's2', status: 'running' });
	});

	it('Set 1: one run at a time among its own runs and those without setId', async () => {
		await startVerifiedRun(user, { kind: 'move_set', id: 'ms1', cameraName: 'external', set: h.SET1 as never });
		expect(h.runQueries[0]).toEqual({ status: 'running', setId: { $in: ['s1', null] } });
		expect(h.calQueries[0]).toMatchObject({ setId: { $in: ['s1', null] } });
		expect(h.created[0]).toMatchObject({ setId: 's1' });
	});

	it('left out: every run counts, the default stamp, the default arm (as before Sets)', async () => {
		await startVerifiedRun(user, { kind: 'move_set', id: 'ms1', cameraName: 'external' });
		expect(h.runQueries[0]).toEqual({ status: 'running' });
		expect(h.calQueries[0]).not.toHaveProperty('setId');
		expect(h.calls.find((c) => c.fn === 'requireIdle')!.set).toBeUndefined();
		expect(h.created[0]).toMatchObject({ setId: 's1' });
	});
});

describe('Next and Stop follow the run, not the picker', () => {
	it("plays a Set 2 run's chunk on Set 2's arm and lease even when Set 1 is picked", async () => {
		h.runDoc = runOf('s2');
		await verifiedRunNext(user, 'r1', h.SET1 as never);
		expect(h.played).toEqual([{ set: h.SET2 }]);
		expect(h.calls.filter((c) => c.fn === 'requireIdle' || c.fn === 'readArm').every((c) => c.set === h.SET2)).toBe(true);
	});

	it('a Set 1 run with Set 1 picked uses the picked Set as it is', async () => {
		h.runDoc = runOf('s1');
		await verifiedRunNext(user, 'r1', h.SET1 as never);
		expect(h.played).toEqual([{ set: h.SET1 }]);
	});

	it("a run's Set that cannot be read: Next refuses and nothing moves", async () => {
		h.runDoc = runOf('s2');
		h.setsById.delete('s2');
		await expect(verifiedRunNext(user, 'r1', h.SET1 as never)).rejects.toMatchObject({ status: 502 });
		expect(h.played).toEqual([]);
		expect(h.calls).toEqual([]);
	});

	it("checks the playing chunk on the run's Set's Pi", async () => {
		h.runDoc = { ...runOf('s2', 'playing'), chunks: [{ from: 0, to: 0, verifyStep: null }] };
		await verifiedRunNext(user, 'r1', h.SET1 as never);
		expect(h.clientCalls).toEqual([{ set: h.SET2, method: 'getActive' }]);
	});

	it("Stop goes to the run's Set's arm and turns its torque back on", async () => {
		h.runDoc = runOf('s2');
		await stopVerifiedRun(user, 'r1', h.SET1 as never);
		expect(h.clientCalls).toEqual([{ set: h.SET2, method: 'stop' }]);
		expect(h.calls).toEqual([{ fn: 'torqueBackOn', set: h.SET2 }]);
	});

	it("Stop still stops when the run's Set cannot be read: the picked Set's arm", async () => {
		h.runDoc = runOf('s2');
		h.setsById.delete('s2');
		await stopVerifiedRun(user, 'r1', h.SET1 as never);
		expect(h.clientCalls).toEqual([{ set: h.SET1, method: 'stop' }]);
	});

	it('a run without setId (from before Sets) is the default Set', async () => {
		expect(await setOfVerifiedRun({}, h.SET2 as never)).toBeUndefined();
		h.runDoc = runOf(null);
		await stopVerifiedRun(user, 'r1');
		expect(h.clientCalls).toEqual([{ set: undefined, method: 'stop' }]);
	});
});

describe('reads by Set', () => {
	it('a run is read from the picked Set only; Set 1 also reads runs without setId', async () => {
		h.runDoc = runOf(null);
		await getVerifiedRun('r1', 'all', h.SET1 as never);
		await getVerifiedRun('r1', 'all', h.SET2 as never);
		expect(h.runQueries).toEqual([
			{ _id: 'r1', setId: { $in: ['s1', null] } },
			{ _id: 'r1', setId: 's2' }
		]);
	});

	it("pose references: the Set's own; Set 1 also those from before Sets; left out, every one", async () => {
		await listPoseCalibrations({ set: h.SET1 as never });
		await listPoseCalibrations({ set: h.SET2 as never });
		await listPoseCalibrations();
		expect(h.calQueries).toEqual([{ status: 'active', setId: { $in: ['s1', null] } }, { status: 'active', setId: 's2' }, { status: 'active' }]);
	});
});
