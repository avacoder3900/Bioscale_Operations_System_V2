/**
 * Every route the arm Pi calls checks its signature the same way, and honours the
 * per-Set auth mode (armPi.authMode, 2026-12-11): tunnel, changes, chute-scans,
 * ot2-commands and the session webhook.
 *
 * The real arm-pi-auth and robot-arm-set run over a mocked Set list. Bodies are
 * ones each route turns away AFTER auth (400) or writes nothing for (changes: 200,
 * no rows), so "let in" is any answer but 401/403 and no database is needed.
 *
 * Not a `+` file, so SvelteKit's router ignores it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	env: { ROBOT_ARM_API_KEY: 'shared-key-123', AGENT_API_KEY: 'agent-key-456-0123456789-0123456789' } as Record<string, string | undefined>,
	sets: [] as Record<string, any>[],
	warnings: [] as string[]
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
	RobotArmEndpoint: {},
	RobotArmRun: {}
}));
vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AuditLog: {}, generateId: () => 'id', OpentronsRobot: {}, Ot2MoveSync: {} }));
vi.mock('$lib/server/robot-arm-client', () => ({ invalidateTunnelCache: () => {} }));
vi.mock('$lib/server/robot-arm-change-log', () => ({ logArmChange: async () => 'row', logChangesFromAudit: async () => 1 }));
vi.mock('$lib/server/robot-arm-chute-scan', () => ({ recordChuteScans: async () => ({ written: 0 }), chuteScanWarning: async () => null }));
vi.mock('$lib/server/robot-arm-animation', () => ({ holdAfterReplayStop: async () => {} }));
vi.mock('$lib/server/robot-arm-arrival', () => ({ logPlayArrival: async () => {} }));
vi.mock('$lib/server/ot2-move-log', () => ({ insertOt2Docs: async () => 0, ot2Docs: () => [] }));
vi.mock('$lib/server/ot2-arm-link', () => ({ robotSlot: () => null }));
vi.mock('$lib/server/permissions', () => ({ requirePermission: () => {} }));

const routes = {
	tunnel: (await import('./tunnel/+server')).POST,
	changes: (await import('./changes/+server')).POST,
	'chute-scans': (await import('./chute-scans/+server')).POST,
	'ot2-commands': (await import('./ot2-commands/+server')).POST,
	webhook: (await import('./webhook/+server')).POST
};
const { _resetArmPiAuth, generateArmPiKeyPair, signArmPiRequestWith } = await import('$lib/server/arm-pi-auth');
const { clearRobotArmSetCache } = await import('$lib/server/robot-arm-set');

type Route = keyof typeof routes;
const pi1 = generateArmPiKeyPair();
const pi2 = generateArmPiKeyPair();
const BODY = '{}';

/** The key each route took before per-Pi keys (unsigned, mode "either"); two Sets exist, so the shared key names Set 1. */
const LEGACY: Record<Route, Record<string, string>> = {
	tunnel: { 'x-api-key': 'shared-key-123', 'x-arm-device': 'robot-arm-pi' },
	changes: { 'x-api-key': 'shared-key-123', 'x-arm-device': 'robot-arm-pi' },
	'chute-scans': { 'x-api-key': 'shared-key-123', 'x-arm-device': 'robot-arm-pi' },
	'ot2-commands': { 'x-api-key': 'shared-key-123', 'x-arm-device': 'robot-arm-pi' },
	webhook: { 'x-agent-api-key': 'agent-key-456-0123456789-0123456789' }
};

function url(route: Route) {
	return `https://bims.example.com/api/robot-arm/${route}`;
}

async function call(route: Route, headers: Record<string, string>, body = BODY): Promise<number> {
	const request = new Request(url(route), { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
	try {
		return ((await routes[route]({ request } as never)) as Response).status;
	} catch (err) {
		// A route that throws error(400) on the body got past auth.
		const status = (err as { status?: number }).status;
		if (typeof status === 'number') return status;
		throw err;
	}
}

function sign(route: Route, seed: string, deviceId: string, body = BODY) {
	return signArmPiRequestWith(seed, deviceId, { method: 'POST', url: url(route), body });
}

const letIn = (status: number) => status !== 401 && status !== 403;

function setMode(mode: 'either' | 'signed' | undefined) {
	h.sets[0].armPi.authMode = mode;
	clearRobotArmSetCache();
}

beforeEach(() => {
	h.sets = [
		{ _id: 's1', number: 1, name: 'Set 1', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi', publicKey: pi1.publicKey }, legacy: { endpointId: 'tunnel' } },
		{ _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'arm-pi-2', publicKey: pi2.publicKey } }
	];
	h.env.ARM_PI_AUTH_MODE = undefined;
	h.warnings = [];
	clearRobotArmSetCache();
	_resetArmPiAuth();
	vi.spyOn(console, 'warn').mockImplementation((line: string) => void h.warnings.push(line));
});

describe.each(Object.keys(routes) as Route[])('POST /api/robot-arm/%s', (route) => {
	it("lets in a call signed by the Set's own key, in either mode", async () => {
		expect(letIn(await call(route, sign(route, pi1.seed, 'robot-arm-pi')))).toBe(true);
		setMode('signed');
		_resetArmPiAuth();
		expect(letIn(await call(route, sign(route, pi1.seed, 'robot-arm-pi')))).toBe(true);
		expect(letIn(await call(route, sign(route, pi2.seed, 'arm-pi-2')))).toBe(true);
	});

	it('refuses a tampered body, path or device', async () => {
		const h1 = sign(route, pi1.seed, 'robot-arm-pi');
		expect(await call(route, h1, '{"url":"https://evil.trycloudflare.com"}')).toBe(401);
		const other: Route = route === 'tunnel' ? 'changes' : 'tunnel';
		expect(await call(route, sign(other, pi1.seed, 'robot-arm-pi'))).toBe(401);
		expect(await call(route, { ...h1, 'x-arm-device': 'arm-pi-2' })).toBe(401);
		expect(h.warnings.join('\n')).toContain('[arm-pi-auth] signature refused');
	});

	it('refuses a replayed signature', async () => {
		const h1 = sign(route, pi1.seed, 'robot-arm-pi');
		expect(letIn(await call(route, h1))).toBe(true);
		expect(await call(route, h1)).toBe(401);
	});

	it("takes the route's old key unsigned in mode either, refuses it in mode signed", async () => {
		expect(letIn(await call(route, LEGACY[route]))).toBe(true);
		setMode('signed');
		expect(await call(route, LEGACY[route])).toBe(401);
		expect(await call(route, { ...LEGACY[route], 'x-arm-device': 'robot-arm-pi' })).toBe(401);
		expect(h.warnings.join('\n')).toContain('[arm-pi-auth] signature refused (no signature)');
		expect(h.warnings.join('\n')).not.toContain('shared-key-123');
		expect(h.warnings.join('\n')).not.toContain('agent-key-456-0123456789-0123456789');
	});

	it("never lets Set 2's key pass as Set 1", async () => {
		const forged = sign(route, pi2.seed, 'robot-arm-pi');
		expect(await call(route, forged)).toBe(401);
		setMode('signed');
		expect(await call(route, { ...sign(route, pi2.seed, 'robot-arm-pi'), ...LEGACY[route] })).toBe(401);
	});

	it('the env ARM_PI_AUTH_MODE wins over the Set', async () => {
		setMode('signed');
		h.env.ARM_PI_AUTH_MODE = 'either';
		expect(letIn(await call(route, LEGACY[route]))).toBe(true);
		setMode(undefined);
		h.env.ARM_PI_AUTH_MODE = 'signed';
		expect(await call(route, LEGACY[route])).toBe(401);
	});

	it('refuses no key at all', async () => {
		expect(await call(route, {})).toBe(401);
		expect(await call(route, { 'x-api-key': 'nope' })).toBe(401);
	});
});

describe('keys per route', () => {
	it('the session webhook never takes the shared arm key; it takes the agent key, as before', async () => {
		expect(await call('webhook', { 'x-api-key': 'shared-key-123' })).toBe(401);
		expect(letIn(await call('webhook', { 'x-api-key': 'agent-key-456-0123456789-0123456789', 'x-arm-device': 'arm-pi-9' }))).toBe(true);
	});

	it('changes and chute-scans still take the agent key in mode either, not in mode signed', async () => {
		for (const route of ['changes', 'chute-scans'] as Route[]) {
			setMode(undefined);
			expect(letIn(await call(route, { 'x-agent-api-key': 'agent-key-456-0123456789-0123456789' }))).toBe(true);
			setMode('signed');
			expect(await call(route, { 'x-agent-api-key': 'agent-key-456-0123456789-0123456789' })).toBe(401);
		}
	});

	it('tunnel and ot2-commands never took the agent key', async () => {
		expect(await call('tunnel', { 'x-api-key': 'agent-key-456-0123456789-0123456789' })).toBe(401);
		expect(await call('ot2-commands', { 'x-api-key': 'agent-key-456-0123456789-0123456789' })).toBe(401);
	});
});
