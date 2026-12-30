import { beforeEach, describe, expect, it, vi } from 'vitest';

// The OT-2 sync takes each run from the robot's GET /runs list (2026-12-10): no GET /runs/:id per open run.

const chain = (value: unknown) => {
	const q: Record<string, unknown> = {};
	for (const m of ['select', 'sort', 'limit']) q[m] = () => q;
	q.lean = async () => value;
	return q;
};

const robotGet = vi.fn();
const inserted: unknown[] = [];
const saved: unknown[] = [];

vi.mock('./db/connection', () => ({ connectDB: async () => undefined }));
vi.mock('./opentrons/proxy', () => ({ getRobot: async () => null, robotGet: (...a: unknown[]) => robotGet(...a) }));
vi.mock('./ot2-arm-link', () => ({ armLinkStatus: async () => ({ status: null }), linkSetFor: async () => undefined, robotSlot: () => null }));
vi.mock('./robot-arm-set', () => ({ stampMoveRows: async (docs: unknown[]) => docs }));
vi.mock('./db/models', () => ({
	Ot2MoveSync: {
		find: () => chain([]),
		findById: () => chain(null),
		updateOne: async (_q: unknown, u: unknown) => void saved.push(u)
	},
	RobotArmMove: {
		find: () => chain([]),
		findOne: () => chain(null),
		insertMany: async (docs: unknown[]) => void inserted.push(...docs)
	}
}));

const { runFromList, syncRobotRecord } = await import('./ot2-move-log');

const run = {
	id: 'run-1',
	status: 'succeeded',
	current: false,
	createdAt: new Date(Date.now() - 3_600_000).toISOString(),
	actions: [],
	errors: [],
	labware: [],
	pipettes: [],
	protocolId: null
};
const command = { id: 'c1', commandType: 'home', status: 'succeeded', startedAt: run.createdAt, completedAt: run.createdAt, params: {} };
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

describe('runFromList', () => {
	it('takes a whole run from the list and refuses a partial one', () => {
		expect(runFromList(run)).toBe(run);
		expect(runFromList({ id: 'run-1', status: 'succeeded' })).toBeNull();
		expect(runFromList({ id: 'run-1', actions: [] })).toBeNull();
		expect(runFromList(null)).toBeNull();
	});
});

describe('syncRobotRecord', () => {
	beforeEach(() => {
		robotGet.mockReset();
		inserted.length = 0;
		saved.length = 0;
	});

	it('reads the run list and the commands, never GET /runs/:id', async () => {
		robotGet.mockImplementation(async (_robot: unknown, path: string) => {
			if (path === '/runs') return json({ data: [run] });
			if (path.startsWith('/runs/run-1/commands')) return json({ data: [command], meta: { totalLength: 1 } });
			throw new Error(`unexpected GET ${path}`);
		});
		const r = await syncRobotRecord({ _id: 'r1', name: 'Robot 1 B14' }, Date.now() + 5000);
		expect(r).toEqual({ robot: 'Robot 1 B14', logged: 1, pending: false, error: null });
		expect(robotGet.mock.calls.map((c) => c[1])).toEqual(['/runs', '/runs/run-1/commands?cursor=0&pageLength=100']);
		expect(inserted).toHaveLength(1);
		expect(saved).toHaveLength(1);
	});

	it('still asks for the run when the list gives it in part', async () => {
		const { actions: _a, ...partial } = run;
		robotGet.mockImplementation(async (_robot: unknown, path: string) => {
			if (path === '/runs') return json({ data: [partial] });
			if (path === '/runs/run-1') return json({ data: run });
			if (path.startsWith('/runs/run-1/commands')) return json({ data: [command], meta: { totalLength: 1 } });
			throw new Error(`unexpected GET ${path}`);
		});
		await syncRobotRecord({ _id: 'r1', name: 'Robot 1 B14' }, Date.now() + 5000);
		expect(robotGet.mock.calls.map((c) => c[1])).toEqual(['/runs', '/runs/run-1', '/runs/run-1/commands?cursor=0&pageLength=100']);
	});
});
