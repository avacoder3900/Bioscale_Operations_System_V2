/**
 * Particle R&D / field split (hub PRD 11 §5.5, P1–P3). No network and no database:
 * `fetch` is a stub that records every request, `$lib/server/db` is mocked.
 * Run: npm run test:unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Doc = Record<string, any>;
let integrations: Doc[] = [];

vi.mock('$lib/server/db', () => {
	const match = (d: Doc, q: Doc) =>
		Object.entries(q).every(([k, v]) =>
			v && typeof v === 'object' && '$ne' in v ? d[k] !== v.$ne : d[k] === v
		);
	const chain = (value: any) => ({ sort: () => chain(value), select: () => chain(value), lean: async () => value });
	return {
		connectDB: vi.fn(async () => {}),
		generateId: () => 'id',
		ParticleDevice: {},
		Integration: {
			find: (q: Doc) => chain(integrations.filter((d) => match(d, q))),
			findOne: (q: Doc) => chain(integrations.find((d) => match(d, q)) ?? null),
			updateOne: vi.fn(async () => ({}))
		}
	};
});

import {
	callFunction,
	renameDevice,
	pingDevice,
	getVariable,
	getDevice,
	getLastVitals,
	listDevices,
	listAllProductDevices,
	listConfiguredProducts,
	getDeviceCommandPolicy,
	clearParticleProductCache,
	ParticleCommandRefusedError,
	FIELD_FUNCTION_ALLOWLIST,
	FIELD_COMMAND_REFUSED
} from './particle';
import { GET as statusGET } from '../../routes/api/particle/status/+server';

const LEGACY = { type: 'particle', accessToken: 'tok-legacy', isActive: true };
const RND = { type: 'particle_product', productSlug: 'rnd-prod', role: 'rnd', accessToken: 'tok-rnd', isActive: true };
const FIELD = { type: 'particle_product', productSlug: 'field-prod', role: 'field', accessToken: 'tok-field', isActive: true };

/** Which fake devices live in which product. */
const FLEET: Record<string, string[]> = { 'rnd-prod': ['devR'], 'field-prod': ['devF'] };

type Call = { method: string; path: string; token: string; body: any };
let calls: Call[] = [];

const reply = (status: number, body: unknown) =>
	({ ok: status >= 200 && status < 300, status, statusText: String(status), json: async () => body }) as Response;

function fakeParticle(input: any, init: any = {}): Response {
	const url = new URL(String(input));
	const path = url.pathname.replace(/^\/v1/, '');
	const token = String(init.headers?.Authorization ?? '').replace('Bearer ', '');
	const method = init.method ?? 'GET';
	calls.push({ method, path, token, body: init.body ? JSON.parse(init.body) : null });

	const tokenFor: Record<string, string> = { 'rnd-prod': 'tok-rnd', 'field-prod': 'tok-field' };
	const m = path.match(/^\/products\/([^/]+)\/(devices|diagnostics)(?:\/([^/]+))?(?:\/([^/]+))?$/);
	if (m) {
		const [, slug, kind, deviceId, tail] = m;
		// A product-scoped token only works on its own product; the legacy token sees all.
		if (token !== 'tok-legacy' && tokenFor[slug] !== token) return reply(403, { error: 'forbidden' });
		const ids = FLEET[slug] ?? [];
		if (!deviceId) {
			return reply(200, {
				devices: ids.map((id) => ({ id, name: id, online: true, platform_id: 13, firmware_version: 97, desired_firmware_version: 98, last_heard: '2026-12-29T10:00:00Z' })),
				meta: { total_pages: 1 }
			});
		}
		if (!ids.includes(deviceId)) return reply(404, { error: 'not found' });
		if (kind === 'diagnostics') return reply(200, { diagnostics: { updated_at: '2026-12-29T10:00:00Z', payload: {} } });
		if (method === 'POST') return reply(200, { return_value: 1 });
		if (tail === 'ping') return reply(200, { online: true, ok: true });
		if (tail) return reply(200, { result: 42 });
		return reply(200, { id: deviceId, name: deviceId, online: true, connected: true });
	}
	if (path === '/products') return reply(200, { products: [{ id: 111 }, { id: 222 }] });
	if (path === '/devices') return reply(200, [{ id: 'devL', name: 'devL', online: true, last_heard: null, platform_id: 13 }]);
	if (/^\/products\/\d+\/devices$/.test(path)) return reply(200, { devices: [], meta: { total_pages: 1 } });
	if (path.startsWith('/devices/') || path.startsWith('/diagnostics/')) {
		return reply(200, method === 'POST' ? { return_value: 7 } : { online: true, ok: true, diagnostics: {} });
	}
	return reply(500, { error: `unexpected ${method} ${path}` });
}

const sentToDevice = (id: string) => calls.filter((c) => c.method !== 'GET' && c.path.includes(`/${id}`));

beforeEach(() => {
	calls = [];
	integrations = [];
	clearParticleProductCache();
	vi.stubGlobal('fetch', vi.fn(async (input: any, init: any) => fakeParticle(input, init)));
});
afterEach(() => vi.unstubAllGlobals());

describe('legacy mode — one token, no product documents', () => {
	beforeEach(() => (integrations = [LEGACY]));

	it('reports no configured products', async () => {
		expect(await listConfiguredProducts()).toEqual([]);
	});

	it('calls a function on the plain device path with the single token, as before', async () => {
		expect(await callFunction('devL', 'run_screen', 'x')).toEqual({ return_value: 7 });
		expect(calls).toEqual([{ method: 'POST', path: '/devices/devL/run_screen', token: 'tok-legacy', body: { arg: 'x' } }]);
	});

	it('does not look up a product for reads or renames', async () => {
		await pingDevice('devL');
		await renameDevice('devL', 'new');
		await getVariable('devL', 'service_flag');
		await getLastVitals('devL');
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			'PUT /devices/devL/ping',
			'PUT /devices/devL',
			'GET /devices/devL/service_flag',
			'GET /diagnostics/devL/last'
		]);
	});

	it('policy: every command allowed', async () => {
		expect(await getDeviceCommandPolicy('devL')).toMatchObject({ mode: 'legacy', commandsAllowed: true });
		expect(calls).toEqual([]);
	});

	it('fails clearly when nothing is configured', async () => {
		integrations = [];
		await expect(callFunction('devL', 'run_screen')).rejects.toThrow(/not configured/);
		expect(calls).toEqual([]);
	});
});

describe('split mode — R&D and field products', () => {
	beforeEach(() => (integrations = [LEGACY, RND, FIELD]));

	it('lists the configured products without tokens', async () => {
		const list = await listConfiguredProducts();
		expect(list).toEqual([
			{ productSlug: 'rnd-prod', role: 'rnd' },
			{ productSlug: 'field-prod', role: 'field' }
		]);
		expect(JSON.stringify(list)).not.toContain('tok-');
	});

	it('commands an R&D device through its product path with the R&D token', async () => {
		expect(await callFunction('devR', 'run_screen', 'a')).toEqual({ return_value: 1 });
		const post = calls.find((c) => c.method === 'POST')!;
		expect(post).toEqual({ method: 'POST', path: '/products/rnd-prod/devices/devR/run_screen', token: 'tok-rnd', body: { arg: 'a' } });
		expect(calls.every((c) => c.token !== 'tok-legacy')).toBe(true);
	});

	it('refuses a command to a field device before anything is sent to it', async () => {
		const err = await callFunction('devF', 'run_screen', 'a').catch((e) => e);
		expect(err).toBeInstanceOf(ParticleCommandRefusedError);
		expect(err.message).toBe(FIELD_COMMAND_REFUSED);
		expect(err).toMatchObject({ status: 403, deviceId: 'devF', productSlug: 'field-prod', productRole: 'field' });
		expect(sentToDevice('devF')).toEqual([]);
	});

	it.each(['run_screen', 'load_assay', 'run_sweep', 'set_service', 'set_wifi_credentials'])(
		'refuses %s on a field device',
		async (fn) => {
			await expect(callFunction('devF', fn)).rejects.toThrow(FIELD_COMMAND_REFUSED);
			expect(sentToDevice('devF')).toEqual([]);
		}
	);

	it('allows only get_state and upload_log on a field device', async () => {
		expect([...FIELD_FUNCTION_ALLOWLIST]).toEqual(['get_state', 'upload_log']);
		for (const fn of FIELD_FUNCTION_ALLOWLIST) {
			expect(await callFunction('devF', fn)).toEqual({ return_value: 1 });
		}
		expect(sentToDevice('devF').map((c) => `${c.path} ${c.token}`)).toEqual([
			'/products/field-prod/devices/devF/get_state tok-field',
			'/products/field-prod/devices/devF/upload_log tok-field'
		]);
	});

	it('refuses to rename a field device, allows renaming an R&D one', async () => {
		await expect(renameDevice('devF', 'x')).rejects.toThrow(FIELD_COMMAND_REFUSED);
		expect(sentToDevice('devF')).toEqual([]);
		await renameDevice('devR', 'bench-1');
		expect(sentToDevice('devR')).toEqual([{ method: 'PUT', path: '/products/rnd-prod/devices/devR', token: 'tok-rnd', body: { name: 'bench-1' } }]);
	});

	it('still reads a field device: get, ping, variable, vitals — all with the field token', async () => {
		expect((await getDevice('devF')).id).toBe('devF');
		expect(await pingDevice('devF')).toEqual({ online: true, ok: true });
		expect(await getVariable('devF', 'service_flag')).toEqual({ result: 42 });
		expect((await getLastVitals('devF')).updatedAt).toBe('2026-12-29T10:00:00Z');
		const onDevice = calls.filter((c) => c.path.includes('devF') && c.path.startsWith('/products/field-prod/'));
		expect(onDevice.length).toBeGreaterThanOrEqual(4);
		expect(onDevice.every((c) => c.token === 'tok-field')).toBe(true);
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
	});

	it('refuses everything for a device in no configured product', async () => {
		const err = await callFunction('devX', 'get_state').catch((e) => e);
		expect(err).toBeInstanceOf(ParticleCommandRefusedError);
		expect(err.message).toMatch(/not in a configured Particle product/);
		await expect(getVariable('devX', 'v')).rejects.toThrow(/not in a configured Particle product/);
		expect(sentToDevice('devX')).toEqual([]);
		// and never falls back to the single token
		expect(calls.every((c) => c.token !== 'tok-legacy')).toBe(true);
	});

	it('refuses the command when the product lookup itself fails (no guessing)', async () => {
		integrations = [{ ...RND, accessToken: 'tok-wrong' }, FIELD];
		await expect(callFunction('devR', 'run_screen')).rejects.toThrow(/Nothing was sent to the device/);
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
	});

	it('ignores product documents that are switched off or incomplete', async () => {
		integrations = [LEGACY, { ...RND, isActive: false }, { ...FIELD, role: 'other' }, { ...FIELD, productSlug: '' }];
		expect(await listConfiguredProducts()).toEqual([]);
	});

	it('policy describes each kind of device', async () => {
		expect(await getDeviceCommandPolicy('devR')).toEqual({ mode: 'split', productSlug: 'rnd-prod', productRole: 'rnd', commandsAllowed: true, allowedFunctions: [] });
		expect(await getDeviceCommandPolicy('devF')).toEqual({ mode: 'split', productSlug: 'field-prod', productRole: 'field', commandsAllowed: false, allowedFunctions: FIELD_FUNCTION_ALLOWLIST });
		expect(await getDeviceCommandPolicy('devX')).toMatchObject({ productSlug: null, commandsAllowed: false });
	});

	it('listDevices returns only configured products, tagged with product and role', async () => {
		const list = await listDevices();
		expect(list.map((d) => [d.id, d.product_slug, d.product_role])).toEqual([
			['devR', 'rnd-prod', 'rnd'],
			['devF', 'field-prod', 'field']
		]);
		expect(calls.some((c) => c.path === '/devices' || c.path === '/products')).toBe(false);
	});

	it('reads each configured product with its own token', async () => {
		await listAllProductDevices('rnd-prod');
		await listAllProductDevices('field-prod');
		expect(calls.map((c) => `${c.path} ${c.token}`)).toEqual([
			'/products/rnd-prod/devices tok-rnd',
			'/products/field-prod/devices tok-field'
		]);
	});
});

describe('GET /api/particle/status', () => {
	const user = { roles: [{ roleId: 'r', roleName: 'Operator', permissions: ['spu:read'] }] };
	const run = async (u: unknown = user) => {
		const res = await statusGET({ locals: { user: u } } as any);
		return { status: res.status, body: await res.json() };
	};

	it('401 without spu:read', async () => {
		integrations = [LEGACY];
		expect((await run(null)).status).toBe(401);
		expect((await run({ roles: [{ roleId: 'r', roleName: 'x', permissions: [] }] })).status).toBe(401);
		expect(calls).toEqual([]);
	});

	it('split mode: asks only for the configured products and never lists every product', async () => {
		integrations = [LEGACY, RND, FIELD];
		const { status, body } = await run();
		expect(status).toBe(200);
		expect(calls.map((c) => c.path)).toEqual(['/products/rnd-prod/devices', '/products/field-prod/devices']);
		expect(body.devices.devR).toMatchObject({ online: true, firmwareVersion: 'v97 → v98', productSlug: 'rnd-prod', productRole: 'rnd' });
		expect(body.devices.devF).toMatchObject({ online: true, productSlug: 'field-prod', productRole: 'field' });
		expect(body.products).toEqual([
			{ productSlug: 'rnd-prod', role: 'rnd' },
			{ productSlug: 'field-prod', role: 'field' }
		]);
		expect(JSON.stringify(body)).not.toContain('tok-');
	});

	it('split mode: one product failing still returns the other, and says which failed', async () => {
		integrations = [RND, { ...FIELD, accessToken: 'tok-wrong' }];
		const { status, body } = await run();
		expect(status).toBe(200);
		expect(Object.keys(body.devices)).toEqual(['devR']);
		expect(body.productErrors).toHaveLength(1);
		expect(body.productErrors[0]).toMatch(/^field-prod: /);
	});

	it('split mode: 502 when every product fails', async () => {
		integrations = [{ ...RND, accessToken: 'tok-wrong' }];
		expect((await run()).status).toBe(502);
	});

	it('legacy mode: unchanged — device list plus every product the token sees', async () => {
		integrations = [LEGACY];
		const { status, body } = await run();
		expect(status).toBe(200);
		expect(calls.map((c) => c.path)).toEqual(['/devices', '/products', '/products/111/devices', '/products/222/devices']);
		expect(body.devices.devL).toMatchObject({ online: true });
		expect(body.products).toBeUndefined();
	});
});
