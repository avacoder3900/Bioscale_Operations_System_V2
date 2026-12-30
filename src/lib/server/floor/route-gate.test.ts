/**
 * The switch: the step runner routes behave exactly as before unless this BIMS
 * is the floor (BIMS_ROLE=floor, not Vercel) AND FLOOR_MONGODB_URI is set. With
 * it on, the floor answers first and a null is relayed to the cloud (never the service).
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

const KEY = 'test-agent-key-0123456789-0123456789';
const envBox = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
const svc = vi.hoisted(() => ({
	runnerAssignment: vi.fn(),
	runnerEvents: vi.fn(),
	runnerControl: vi.fn(),
	runnerHeartbeat: vi.fn(),
	runnerCheckCart: vi.fn()
}));
const floor = vi.hoisted(() => ({
	floorRuntime: vi.fn(),
	assignment: vi.fn(),
	control: vi.fn(),
	checkCart: vi.fn(),
	heartbeat: vi.fn(),
	events: vi.fn()
}));

vi.mock('$env/dynamic/private', () => envBox);
vi.mock('$lib/server/step-program/service', () => {
	class StepProgramError extends Error {
		constructor(
			public status: number,
			message: string
		) {
			super(message);
		}
	}
	return { StepProgramError, ...svc };
});
vi.mock('$lib/server/floor/runtime', () => ({ floorRuntime: floor.floorRuntime }));
vi.mock('$lib/server/floor/handlers', () => ({
	assignment: floor.assignment,
	control: floor.control,
	checkCart: floor.checkCart,
	heartbeat: floor.heartbeat,
	events: floor.events
}));

import * as assignmentRoute from '../../../routes/api/agent/step-runner/assignment/+server';
import * as eventsRoute from '../../../routes/api/agent/step-runner/events/+server';
import * as controlRoute from '../../../routes/api/agent/step-runner/control/+server';
import * as heartbeatRoute from '../../../routes/api/agent/step-runner/heartbeat/+server';
import * as checkCartRoute from '../../../routes/api/agent/step-runner/check-cart/+server';
import * as statusRoute from '../../../routes/api/agent/floor/status/+server';
import { floorEnabled, floorConfig, DEFAULT_CLOUD_URL } from './config';
import { StepProgramError } from '$lib/server/step-program/service';

const BASE = 'http://bims.test/api/agent/step-runner';
type Handler = (ev: any) => Promise<Response>;
const call = (h: unknown, req: Request) => (h as Handler)({ request: req, url: new URL(req.url) });
const get = (path: string) => new Request(`${BASE}/${path}`, { headers: { 'x-agent-api-key': KEY } });
const post = (path: string, b: unknown) =>
	new Request(`${BASE}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-api-key': KEY }, body: JSON.stringify(b) });

const ON = { AGENT_API_KEY: KEY, BIMS_ROLE: 'floor', FLOOR_MONGODB_URI: 'mongodb://127.0.0.1:27017/?replicaSet=floor', MONGODB_URI: 'mongodb+srv://atlas' };

function setEnv(e: Record<string, string | undefined>) {
	for (const k of Object.keys(envBox.env)) delete envBox.env[k];
	Object.assign(envBox.env, e);
}

async function callAll() {
	await call(assignmentRoute.GET, get('assignment?deviceId=ot2-b07-steprunner&waitMs=20000'));
	await call(controlRoute.GET, get('control?deviceId=ot2-b07-steprunner&runId=r1&after=2&waitMs=20000'));
	await call(checkCartRoute.POST, post('check-cart', { deviceId: 'ot2-b07-steprunner', runId: 'r1', cart: 1, barcode: 'B1' }));
	await call(heartbeatRoute.POST, post('heartbeat', { deviceId: 'ot2-b07-steprunner', state: 'idle' }));
	await call(eventsRoute.POST, post('events', { deviceId: 'ot2-b07-steprunner', runId: 'r1', events: [{ seq: 1 }] }));
}

beforeEach(() => {
	for (const f of [...Object.values(svc), ...Object.values(floor)]) f.mockReset();
	svc.runnerAssignment.mockResolvedValue(null);
	svc.runnerControl.mockResolvedValue(null);
	svc.runnerCheckCart.mockResolvedValue({ decision: 'skip', reason: 'cloud' });
	svc.runnerHeartbeat.mockResolvedValue({ ok: true });
	svc.runnerEvents.mockResolvedValue({ accepted: 1, control: null });
});

describe('floorEnabled', () => {
	it('needs the floor role and FLOOR_MONGODB_URI, and is never on for Vercel', () => {
		expect(floorEnabled({})).toBe(false);
		expect(floorEnabled({ BIMS_ROLE: 'floor' })).toBe(false);
		expect(floorEnabled({ FLOOR_MONGODB_URI: 'mongodb://x' })).toBe(false);
		expect(floorEnabled({ BIMS_ROLE: 'floor', FLOOR_MONGODB_URI: '  ' })).toBe(false);
		expect(floorEnabled({ ...ON, VERCEL: '1' })).toBe(false);
		expect(floorEnabled(ON)).toBe(true);
	});

	it('the mirror reads MONGODB_URI until FLOOR_MIRROR_URI is set; the cloud defaults to production', () => {
		expect(floorConfig(ON)).toMatchObject({ mirrorUri: 'mongodb+srv://atlas', mirrorUsesMainUri: true, cloudUrl: DEFAULT_CLOUD_URL, agentKey: KEY });
		expect(floorConfig({ ...ON, FLOOR_MIRROR_URI: 'mongodb+srv://ro', FLOOR_CLOUD_URL: 'https://x.test/' })).toMatchObject({
			mirrorUri: 'mongodb+srv://ro',
			mirrorUsesMainUri: false,
			cloudUrl: 'https://x.test'
		});
		expect(floorConfig({ BIMS_ROLE: 'floor' })).toBeNull();
	});
});

describe('switched off: the routes behave exactly as before', () => {
	it.each([
		['no floor role', { AGENT_API_KEY: KEY, FLOOR_MONGODB_URI: 'mongodb://x' }],
		['floor role, no FLOOR_MONGODB_URI', { AGENT_API_KEY: KEY, BIMS_ROLE: 'floor' }],
		['on Vercel', { ...ON, VERCEL: '1' }]
	])('%s', async (_name, e) => {
		setEnv(e);
		await callAll();
		expect(floor.floorRuntime).not.toHaveBeenCalled();
		for (const f of [floor.assignment, floor.control, floor.checkCart, floor.heartbeat, floor.events]) expect(f).not.toHaveBeenCalled();
		expect(svc.runnerAssignment).toHaveBeenCalledWith('ot2-b07-steprunner', 20000, expect.any(AbortSignal));
		expect(svc.runnerControl).toHaveBeenCalledWith('ot2-b07-steprunner', 'r1', 2, 20000, expect.any(AbortSignal));
		expect(svc.runnerCheckCart).toHaveBeenCalledWith('ot2-b07-steprunner', 'r1', 1, 'B1');
		expect(svc.runnerHeartbeat).toHaveBeenCalledWith('ot2-b07-steprunner', { deviceId: 'ot2-b07-steprunner', state: 'idle' });
		expect(svc.runnerEvents).toHaveBeenCalledWith('ot2-b07-steprunner', 'r1', [{ seq: 1 }]);
	});

	it('the status route says so', async () => {
		setEnv({ AGENT_API_KEY: KEY });
		const res = await call(statusRoute.GET, new Request('http://bims.test/api/agent/floor/status', { headers: { 'x-agent-api-key': KEY } }));
		expect(await res.json()).toEqual({ enabled: false });
		expect(floor.floorRuntime).not.toHaveBeenCalled();
	});
});

describe('switched on', () => {
	// The relay's modules load on first use; loaded here so a busy machine does not time the tests out.
	beforeAll(async () => {
		await import('./relay');
		await import('./outbox');
	}, 60_000);

	beforeEach(() => {
		setEnv(ON);
		floor.floorRuntime.mockReturnValue({ rt: true });
	});

	it('a floor answer is sent and the service is not called', async () => {
		floor.checkCart.mockResolvedValue(new Response(JSON.stringify({ decision: 'fill', reason: null })));
		const res = await call(checkCartRoute.POST, post('check-cart', { deviceId: 'ot2-b07-steprunner', runId: 'r1', cart: 1, barcode: 'B1' }));
		expect(await res.json()).toEqual({ decision: 'fill', reason: null });
		expect(floor.checkCart).toHaveBeenCalledWith({ rt: true }, 'ot2-b07-steprunner', 'r1', 1, 'B1');
		expect(svc.runnerCheckCart).not.toHaveBeenCalled();
	});

	it('a null from the floor (not ready) is relayed to the cloud, never the service', async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
		vi.stubGlobal('fetch', fetchMock);
		for (const f of [floor.assignment, floor.control, floor.checkCart, floor.heartbeat, floor.events]) f.mockResolvedValue(null);
		await callAll();
		for (const f of Object.values(svc)) expect(f).not.toHaveBeenCalled();
		const urls = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]));
		expect(urls).toEqual([
			expect.stringMatching(/\/api\/agent\/step-runner\/assignment\?deviceId=ot2-b07-steprunner&waitMs=\d+$/),
			expect.stringMatching(/\/api\/agent\/step-runner\/control\?deviceId=ot2-b07-steprunner&runId=r1&after=2&waitMs=\d+$/),
			expect.stringMatching(/\/api\/agent\/step-runner\/check-cart$/),
			expect.stringMatching(/\/api\/agent\/step-runner\/heartbeat$/),
			expect.stringMatching(/\/api\/agent\/step-runner\/events$/)
		]);
		vi.unstubAllGlobals();
	});

	it('a floor error is relayed too; a refusal meant for the runner is not', async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', fetchMock);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		floor.control.mockRejectedValue(new Error('local db hiccup'));
		const r1 = await call(controlRoute.GET, get('control?deviceId=ot2-b07-steprunner&runId=r1'));
		expect(r1.status).toBe(204);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(svc.runnerControl).not.toHaveBeenCalled();
		floor.events.mockRejectedValue(new StepProgramError(503, 'Floor Outbox Unavailable'));
		const res = await call(eventsRoute.POST, post('events', { deviceId: 'ot2-b07-steprunner', runId: 'r1', events: [] }));
		expect(res.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(svc.runnerEvents).not.toHaveBeenCalled();
		warn.mockRestore();
		vi.unstubAllGlobals();
	});

	it('events of a run with earlier entries in the outbox are refused (503), not relayed', async () => {
		const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);
		floor.floorRuntime.mockReturnValue({ outbox: { hasPending: (scope: string) => scope === 'run:r1' } });
		floor.events.mockResolvedValue(null);
		const res = await call(eventsRoute.POST, post('events', { deviceId: 'ot2-b07-steprunner', runId: 'r1', events: [{ seq: 3 }] }));
		expect(res.status).toBe(503);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(svc.runnerEvents).not.toHaveBeenCalled();
		vi.unstubAllGlobals();
	});

	it('the relay sends the runner key and the body as sent, and passes the cloud answer back', async () => {
		const fetchMock = vi.fn(async (_u: string, _i: RequestInit) => new Response(JSON.stringify({ error: 'Run Not Active' }), { status: 409, headers: { 'content-type': 'application/json' } }));
		vi.stubGlobal('fetch', fetchMock);
		floor.checkCart.mockResolvedValue(null);
		const body = { deviceId: 'ot2-b07-steprunner', runId: 'r1', cart: 1, barcode: 'B1', extra: 'kept' };
		const res = await call(checkCartRoute.POST, post('check-cart', body));
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: 'Run Not Active' });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://bioscale-operations-system-mongodb.vercel.app/api/agent/step-runner/check-cart');
		expect((init.headers as Record<string, string>)['x-agent-api-key']).toBe(KEY);
		expect(JSON.parse(String(init.body))).toEqual(body);
		vi.unstubAllGlobals();
	});

	it('the status route only exports its handler', () => {
		expect(Object.keys(statusRoute)).toEqual(['GET']);
	});
});
