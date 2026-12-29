/**
 * The Pi's Change Log route takes the calling Pi's Set (per-Pi keys, Step 5).
 * Named `server.test.ts` so SvelteKit's router ignores it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	env: { ROBOT_ARM_API_KEY: 'shared-key-123', AGENT_API_KEY: 'agent-key-456-0123456789-0123456789' } as Record<string, string | undefined>,
	sets: [] as Record<string, any>[],
	logged: [] as { setId: unknown }[]
}));

vi.mock('$env/dynamic/private', () => ({ env: h.env }));
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmSet: {
		find: (filter: Record<string, unknown>) => ({
			sort: () => ({ lean: async () => h.sets.filter((s) => !('armPi.publicKey' in filter) || s.armPi.publicKey) })
		})
	}
}));
vi.mock('$lib/server/robot-arm-change-log', () => ({
	logArmChange: async (_u: unknown, _c: unknown, o: { setId?: unknown }) => {
		h.logged.push({ setId: o?.setId });
		return 'row-id';
	}
}));
vi.mock('./body', () => ({
	parseChangesBody: () => ({ host: 'pi', changes: [{ index: 0, change: {} }], rejected: [] })
}));

const { POST } = await import('./+server');
const { _resetArmPiAuth, generateArmPiKeyPair, signArmPiRequestWith } = await import('$lib/server/arm-pi-auth');
const { clearRobotArmSetCache } = await import('$lib/server/robot-arm-set');

const pi2 = generateArmPiKeyPair();
const SET1 = { _id: 's1', number: 1, armPi: { deviceId: 'robot-arm-pi' } };
const SET2 = { _id: 's2', number: 2, armPi: { deviceId: 'arm-pi-2', publicKey: pi2.publicKey } };
const ROUTE = 'https://bims.example.com/api/robot-arm/changes';
const BODY = '{"changes":[]}';

function call(headers: Record<string, string>) {
	return POST({ request: new Request(ROUTE, { method: 'POST', body: BODY, headers }) } as never) as Promise<Response>;
}

beforeEach(() => {
	h.sets = [SET1, SET2];
	h.logged = [];
	clearRobotArmSetCache();
	_resetArmPiAuth();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('POST /api/robot-arm/changes', () => {
	it("stamps a signed Pi's rows with its own Set", async () => {
		const res = await call(signArmPiRequestWith(pi2.seed, 'arm-pi-2', { method: 'POST', url: ROUTE, body: BODY }));
		expect(res.status).toBe(200);
		expect(h.logged).toEqual([{ setId: 's2' }]);
	});

	it('the shared key with Set 1 named stamps Set 1', async () => {
		expect((await call({ 'x-api-key': 'shared-key-123', 'x-arm-device': 'robot-arm-pi' })).status).toBe(200);
		expect(h.logged).toEqual([{ setId: 's1' }]);
	});

	it('the agent key still works and names no Set (the default Set)', async () => {
		expect((await call({ 'x-api-key': 'agent-key-456-0123456789-0123456789' })).status).toBe(200);
		expect(h.logged).toEqual([{ setId: null }]);
	});

	it('refuses an unsigned call as Set 2, and a wrong key', async () => {
		expect((await call({ 'x-api-key': 'shared-key-123', 'x-arm-device': 'arm-pi-2' })).status).toBe(403);
		expect((await call({ 'x-api-key': 'nope' })).status).toBe(401);
		expect(h.logged).toEqual([]);
	});
});
