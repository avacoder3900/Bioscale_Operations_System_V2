import { describe, it, expect, vi, beforeEach } from 'vitest';

// The run holder per Robot Arm Set (ROBOT-ARM-SETS-DESIGN "Run holder"): Set 1 = its id or a run without one.

const filters: Record<string, unknown>[] = [];
const OPEN = { _id: 'r1', runId: 'pi-r1', type: 'teleop', status: 'running', triggeredBy: { _id: 'u1', username: 'alex' }, startedAt: new Date() };
let answer: Record<string, unknown> | null = OPEN;

vi.mock('$lib/server/db/models', () => ({
	RobotArmRun: {
		findOne: (filter: Record<string, unknown>) => {
			filters.push(filter);
			const chain = { select: () => chain, sort: () => chain, lean: async () => answer };
			return chain;
		},
		findById: () => ({ select: () => ({ lean: async () => null }) })
	}
}));

const { deriveArmHolder } = await import('./robot-arm-lock');

const SET1 = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi' } };
const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'pi-2' } };

describe('deriveArmHolder per Set', () => {
	beforeEach(() => {
		filters.length = 0;
		answer = OPEN;
	});

	it('Set 1 asks for its own runs or runs without a setId', async () => {
		const h = await deriveArmHolder(SET1);
		expect(filters[0]).toMatchObject({ status: { $in: ['pending', 'running'] }, setId: { $in: ['s1', null] } });
		expect(h?.username).toBe('alex');
	});

	it("Set N asks only for its own runs, so Set 1's open run is not its holder", async () => {
		answer = null;
		expect(await deriveArmHolder(SET2)).toBeNull();
		expect(filters[0]).toMatchObject({ setId: 's2' });
	});

	it('left out or no Set row: every run, as before', async () => {
		await deriveArmHolder();
		await deriveArmHolder(null);
		expect(filters.every((f) => !('setId' in f))).toBe(true);
	});
});
