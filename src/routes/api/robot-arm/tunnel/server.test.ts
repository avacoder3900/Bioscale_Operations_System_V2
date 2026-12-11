/**
 * Tunnel registration per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 5, per-Pi keys).
 *
 * The real arm-pi-auth and robot-arm-set run over a mocked database: a signed
 * call from Set 2's Pi writes 'tunnel:<setId>', the shared key writes Set 1's
 * 'tunnel' exactly as before, and nothing else gets in.
 *
 * Named `server.test.ts` (not `+server.test.ts`) so SvelteKit's router ignores it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	env: { ROBOT_ARM_API_KEY: 'shared-key-123' } as Record<string, string | undefined>,
	sets: [] as Record<string, any>[],
	endpoints: new Map<string, { url: string }>(),
	updates: [] as { id: string; url: string }[],
	audits: [] as Record<string, unknown>[],
	changeLogs: [] as { recordId: unknown; setId: unknown }[],
	invalidated: 0
}));

vi.mock('$env/dynamic/private', () => ({ env: h.env }));
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db/models', () => ({
	RobotArmSet: {
		find: (filter: Record<string, unknown>) => ({
			sort: () => ({
				lean: async () =>
					h.sets
						.filter((s) => s.active !== false)
						.filter((s) => !('armPi.publicKey' in filter) || s.armPi.publicKey)
						.sort((a, b) => a.number - b.number)
			})
		})
	},
	RobotArmEndpoint: {
		findById: (id: string) => ({ lean: async () => h.endpoints.get(id) ?? null }),
		updateOne: async (f: { _id: string }, u: { $set: { url: string } }) => {
			h.updates.push({ id: f._id, url: u.$set.url });
			h.endpoints.set(f._id, { url: u.$set.url });
		}
	}
}));
vi.mock('$lib/server/db', () => ({
	AuditLog: { create: async (doc: Record<string, unknown>) => h.audits.push(doc) },
	generateId: () => 'audit-id'
}));
vi.mock('$lib/server/robot-arm-client', () => ({ invalidateTunnelCache: () => h.invalidated++ }));
vi.mock('$lib/server/robot-arm-change-log', () => ({
	logChangesFromAudit: async (_u: unknown, a: { recordId: unknown }, o: { setId?: unknown }) => {
		h.changeLogs.push({ recordId: a.recordId, setId: o?.setId });
		return 1;
	}
}));

const { POST } = await import('./+server');
const { _resetArmPiAuth, generateArmPiKeyPair, signArmPiRequestWith } = await import('$lib/server/arm-pi-auth');
const { clearRobotArmSetCache } = await import('$lib/server/robot-arm-set');

const pi1 = generateArmPiKeyPair();
const pi2 = generateArmPiKeyPair();
const SET1 = {
	_id: 's1',
	number: 1,
	name: 'Robot 3 B07 Set',
	opentron: { robotId: 'b07' },
	armPi: { deviceId: 'robot-arm-pi', publicKey: null as string | null },
	legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
};
const SET2 = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'arm-pi-2', publicKey: pi2.publicKey }, legacy: null };

const ROUTE = 'https://bims.example.com/api/robot-arm/tunnel';
const URL1 = 'https://alpha-beta.trycloudflare.com';

function call(headers: Record<string, string>, url = URL1) {
	const body = JSON.stringify({ url });
	const req = new Request(ROUTE, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
	return POST({ request: req } as never) as Promise<Response>;
}

function signed(seed: string, deviceId: string, url = URL1) {
	return signArmPiRequestWith(seed, deviceId, { method: 'POST', url: ROUTE, body: JSON.stringify({ url }) });
}

beforeEach(() => {
	h.sets = [SET1];
	h.endpoints.clear();
	h.updates = [];
	h.audits = [];
	h.changeLogs = [];
	h.invalidated = 0;
	h.env.ARM_PI_AUTH_MODE = undefined;
	SET1.armPi.publicKey = null;
	clearRobotArmSetCache();
	_resetArmPiAuth();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('POST /api/robot-arm/tunnel', () => {
	it("Set 1's Pi on the shared key, no header: 'tunnel', as today", async () => {
		const res = await call({ 'x-api-key': 'shared-key-123' });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, changed: true });
		expect(h.updates).toEqual([{ id: 'tunnel', url: URL1 }]);
		expect(h.audits[0]).toMatchObject({ recordId: 'tunnel', changedBy: 'robot-arm-pi' });
		expect(h.changeLogs).toEqual([{ recordId: 'tunnel', setId: 's1' }]);
		expect(h.invalidated).toBe(1);
	});

	it("no Set row yet: 'tunnel' and 'robot-arm-pi', as before Sets", async () => {
		h.sets = [];
		expect((await call({ 'x-api-key': 'shared-key-123' })).status).toBe(200);
		expect(h.updates).toEqual([{ id: 'tunnel', url: URL1 }]);
		expect(h.audits[0]).toMatchObject({ changedBy: 'robot-arm-pi' });
		expect(h.changeLogs).toEqual([{ recordId: 'tunnel', setId: null }]);
	});

	it("Set 2's Pi, signed with its own key: 'tunnel:s2'", async () => {
		h.sets = [SET1, SET2];
		const res = await call(signed(pi2.seed, 'arm-pi-2'));
		expect(res.status).toBe(200);
		expect(h.updates).toEqual([{ id: 'tunnel:s2', url: URL1 }]);
		expect(h.audits[0]).toMatchObject({ recordId: 'tunnel:s2', changedBy: 'arm-pi-2' });
		expect(h.changeLogs).toEqual([{ recordId: 'tunnel:s2', setId: 's2' }]);
	});

	it("Set 1's Pi, signed: still 'tunnel'", async () => {
		SET1.armPi.publicKey = pi1.publicKey;
		h.sets = [SET1, SET2];
		expect((await call(signed(pi1.seed, 'robot-arm-pi'))).status).toBe(200);
		expect(h.updates).toEqual([{ id: 'tunnel', url: URL1 }]);
	});

	it('a heartbeat with the same URL writes no audit row', async () => {
		h.sets = [SET1, SET2];
		await call(signed(pi2.seed, 'arm-pi-2'));
		await call(signed(pi2.seed, 'arm-pi-2'));
		expect(h.updates).toHaveLength(2);
		expect(h.audits).toHaveLength(1);
	});

	it("the shared key naming Set 2's device is refused: nothing written", async () => {
		h.sets = [SET1, SET2];
		const res = await call({ 'x-api-key': 'shared-key-123', 'x-arm-device': 'arm-pi-2' });
		expect(res.status).toBe(403);
		expect(h.updates).toEqual([]);
	});

	it('an unknown device is refused', async () => {
		const res = await call({ 'x-api-key': 'shared-key-123', 'x-arm-device': 'arm-pi-7' });
		expect(res.status).toBe(403);
		expect(h.updates).toEqual([]);
	});

	it('a missing header is refused once two Sets exist', async () => {
		h.sets = [SET1, SET2];
		expect((await call({ 'x-api-key': 'shared-key-123' })).status).toBe(403);
		expect((await call({ 'x-api-key': 'shared-key-123', 'x-arm-device': 'robot-arm-pi' })).status).toBe(200);
		expect(h.updates).toEqual([{ id: 'tunnel', url: URL1 }]);
	});

	it("a key no Set holds, or Set 2's key as Set 1, is refused", async () => {
		h.sets = [SET1, SET2];
		const stranger = generateArmPiKeyPair();
		expect((await call(signed(stranger.seed, 'arm-pi-2'))).status).toBe(401);
		expect((await call(signed(pi2.seed, 'robot-arm-pi'))).status).toBe(401);
		expect(h.updates).toEqual([]);
	});

	it('a replayed registration is refused', async () => {
		h.sets = [SET1, SET2];
		const headers = signed(pi2.seed, 'arm-pi-2');
		expect((await call(headers)).status).toBe(200);
		expect((await call(headers)).status).toBe(401);
		expect(h.updates).toHaveLength(1);
	});

	it('a wrong key is 401; ARM_PI_AUTH_MODE=signed refuses the shared key', async () => {
		expect((await call({ 'x-api-key': 'wrong' })).status).toBe(401);
		h.env.ARM_PI_AUTH_MODE = 'signed';
		expect((await call({ 'x-api-key': 'shared-key-123' })).status).toBe(401);
		h.sets = [SET1, SET2];
		expect((await call(signed(pi2.seed, 'arm-pi-2'))).status).toBe(200);
	});

	it('still refuses a URL that is not a trycloudflare origin', async () => {
		expect((await call({ 'x-api-key': 'shared-key-123' }, 'https://evil.example.com')).status).toBe(400);
		expect(h.updates).toEqual([]);
	});
});
