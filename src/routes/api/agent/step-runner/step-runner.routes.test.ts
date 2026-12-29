/**
 * Route-level tests of the runner wire (STEP-PROGRAM-1 §8):
 * /api/agent/step-runner/{assignment,events,control,heartbeat,check-cart}.
 * The service is mocked; these check the agent key, the body / query
 * handling, the status codes (204 when nothing is waiting) and that every
 * route file exports request handlers only (anything else breaks the build).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const KEY = 'test-agent-key-0123456789-0123456789';

const svc = vi.hoisted(() => ({
	runnerAssignment: vi.fn(),
	runnerEvents: vi.fn(),
	runnerControl: vi.fn(),
	runnerHeartbeat: vi.fn(),
	runnerCheckCart: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: { AGENT_API_KEY: 'test-agent-key-0123456789-0123456789' } }));
vi.mock('$lib/server/step-program/service', () => {
	class StepProgramError extends Error {
		constructor(
			public status: number,
			message: string
		) {
			super(message);
			this.name = 'StepProgramError';
		}
	}
	return { StepProgramError, ...svc };
});

import * as assignmentRoute from './assignment/+server';
import * as eventsRoute from './events/+server';
import * as controlRoute from './control/+server';
import * as heartbeatRoute from './heartbeat/+server';
import * as checkCartRoute from './check-cart/+server';
import { StepProgramError } from '$lib/server/step-program/service';

const BASE = 'http://bims.test/api/agent/step-runner';

type Handler = (ev: any) => Promise<Response>;
const call = (h: unknown, req: Request) => (h as Handler)({ request: req, url: new URL(req.url) });

function get(path: string, key: string | null = KEY): Request {
	return new Request(`${BASE}/${path}`, { headers: key ? { 'x-agent-api-key': key } : {} });
}
function post(path: string, body: unknown, key: string | null = KEY): Request {
	return new Request(`${BASE}/${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...(key ? { 'x-agent-api-key': key } : {}) },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	});
}

/** requireAgentApiKey throws SvelteKit's error(401); the framework answers it. */
async function expect401(p: Promise<Response>) {
	await expect(p).rejects.toMatchObject({ status: 401 });
}

beforeEach(() => {
	for (const f of Object.values(svc)) f.mockReset();
});

const ROUTES: [string, Record<string, unknown>, 'GET' | 'POST'][] = [
	['assignment', assignmentRoute, 'GET'],
	['events', eventsRoute, 'POST'],
	['control', controlRoute, 'GET'],
	['heartbeat', heartbeatRoute, 'POST'],
	['check-cart', checkCartRoute, 'POST']
];

describe('route files', () => {
	it.each(ROUTES)('%s exports only its request handler', (_name, mod, method) => {
		expect(Object.keys(mod).sort()).toEqual([method]);
	});
});

describe('agent key', () => {
	it.each(ROUTES)('%s refuses a request without the key', async (name, mod, method) => {
		const req = method === 'GET' ? get(`${name}?deviceId=ot2-b14-steprunner`, null) : post(name, { deviceId: 'ot2-b14-steprunner' }, null);
		await expect401(call(mod[method], req));
		for (const f of Object.values(svc)) expect(f).not.toHaveBeenCalled();
	});

	it.each(ROUTES)('%s refuses a wrong key', async (name, mod, method) => {
		const wrong = 'x'.repeat(KEY.length);
		const req = method === 'GET' ? get(`${name}?deviceId=d`, wrong) : post(name, { deviceId: 'd' }, wrong);
		await expect401(call(mod[method], req));
	});

	it('accepts the key as a Bearer token too', async () => {
		svc.runnerAssignment.mockResolvedValue(null);
		const req = new Request(`${BASE}/assignment?deviceId=d`, { headers: { authorization: `Bearer ${KEY}` } });
		expect((await call(assignmentRoute.GET, req)).status).toBe(204);
	});
});

describe('GET assignment', () => {
	it('answers 204 when no run is waiting', async () => {
		svc.runnerAssignment.mockResolvedValue(null);
		const res = await call(assignmentRoute.GET, get('assignment?deviceId=ot2-b14-steprunner&waitMs=15000'));
		expect(res.status).toBe(204);
		expect(await res.text()).toBe('');
		expect(svc.runnerAssignment).toHaveBeenCalledWith('ot2-b14-steprunner', 15000, expect.any(AbortSignal));
	});

	it('answers 200 with the assignment', async () => {
		svc.runnerAssignment.mockResolvedValue({ runId: 'r1', stamp: 'abc' });
		const res = await call(assignmentRoute.GET, get('assignment?deviceId=ot2-b14-steprunner'));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ runId: 'r1', stamp: 'abc' });
		expect(svc.runnerAssignment).toHaveBeenCalledWith('ot2-b14-steprunner', 0, expect.any(AbortSignal));
	});

	it('passes a missing deviceId through as empty for the service to refuse', async () => {
		svc.runnerAssignment.mockRejectedValue(new StepProgramError(400, 'Device Required'));
		const res = await call(assignmentRoute.GET, get('assignment'));
		expect(svc.runnerAssignment).toHaveBeenCalledWith('', 0, expect.any(AbortSignal));
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'Device Required' });
	});

	it('turns an unexpected error into a 500 without its text', async () => {
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		svc.runnerAssignment.mockRejectedValue(new Error('mongo exploded'));
		const res = await call(assignmentRoute.GET, get('assignment?deviceId=d'));
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: 'Server Error' });
		spy.mockRestore();
	});
});

describe('GET control', () => {
	it('answers 204 when no new control', async () => {
		svc.runnerControl.mockResolvedValue(null);
		const res = await call(controlRoute.GET, get('control?deviceId=d1&runId=r1&after=3&waitMs=20000'));
		expect(res.status).toBe(204);
		expect(svc.runnerControl).toHaveBeenCalledWith('d1', 'r1', 3, 20000, expect.any(AbortSignal));
	});

	it('answers 200 {seq, action}', async () => {
		svc.runnerControl.mockResolvedValue({ seq: 4, action: 'pause' });
		const res = await call(controlRoute.GET, get('control?deviceId=d1&runId=r1&after=3'));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ seq: 4, action: 'pause' });
	});

	it('defaults after and waitMs to 0', async () => {
		svc.runnerControl.mockResolvedValue(null);
		await call(controlRoute.GET, get('control?deviceId=d1&runId=r1'));
		expect(svc.runnerControl).toHaveBeenCalledWith('d1', 'r1', 0, 0, expect.any(AbortSignal));
	});

	it('passes the service’s refusal through with its status', async () => {
		svc.runnerControl.mockRejectedValue(new StepProgramError(404, 'Run Not Found'));
		const res = await call(controlRoute.GET, get('control?deviceId=d1&runId=nope'));
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: 'Run Not Found' });
	});
});

describe('POST events', () => {
	it('hands the events to the service and answers {accepted, control}', async () => {
		svc.runnerEvents.mockResolvedValue({ accepted: 2, control: null });
		const events = [
			{ seq: 1, kind: 'run_state', at: 't', detail: { state: 'running' } },
			{ seq: 2, kind: 'step_start', at: 't', track: 'ot2', stepId: 's1' }
		];
		const res = await call(eventsRoute.POST, post('events', { deviceId: 'd1', runId: 'r1', events }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ accepted: 2, control: null });
		expect(svc.runnerEvents).toHaveBeenCalledWith('d1', 'r1', events);
	});

	it('refuses a body that is not JSON with 400', async () => {
		const res = await call(eventsRoute.POST, post('events', '{not json'));
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'Invalid JSON Body' });
		expect(svc.runnerEvents).not.toHaveBeenCalled();
	});

	it('refuses a JSON array or scalar body with 400', async () => {
		for (const body of ['[1,2]', '42', 'null']) {
			const res = await call(eventsRoute.POST, post('events', body));
			expect(res.status).toBe(400);
		}
		expect(svc.runnerEvents).not.toHaveBeenCalled();
	});

	it('passes the service’s validation refusal through (too many events)', async () => {
		svc.runnerEvents.mockRejectedValue(new StepProgramError(400, 'Too Many Events'));
		const res = await call(eventsRoute.POST, post('events', { deviceId: 'd1', runId: 'r1', events: [] }));
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'Too Many Events' });
	});

	it('passes a missing deviceId / runId through as empty strings', async () => {
		svc.runnerEvents.mockResolvedValue({ accepted: 0, control: null });
		await call(eventsRoute.POST, post('events', { events: [] }));
		expect(svc.runnerEvents).toHaveBeenCalledWith('', '', []);
	});
});

describe('POST heartbeat', () => {
	it('answers {ok, serverTime}', async () => {
		svc.runnerHeartbeat.mockResolvedValue({ ok: true, serverTime: '2026-12-04T00:00:00.000Z' });
		const body = { deviceId: 'd1', version: '0.1.0', robot: { api_version: '8.0.0', system_version: 'v1' }, armLink: { up: true }, state: 'idle', runId: null };
		const res = await call(heartbeatRoute.POST, post('heartbeat', body));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, serverTime: '2026-12-04T00:00:00.000Z' });
		expect(svc.runnerHeartbeat).toHaveBeenCalledWith('d1', body);
	});

	it('refuses a bad body with 400', async () => {
		const res = await call(heartbeatRoute.POST, post('heartbeat', 'nope'));
		expect(res.status).toBe(400);
		expect(svc.runnerHeartbeat).not.toHaveBeenCalled();
	});

	it('passes the service’s refusal through', async () => {
		svc.runnerHeartbeat.mockRejectedValue(new StepProgramError(400, 'Unknown Device'));
		const res = await call(heartbeatRoute.POST, post('heartbeat', { deviceId: 'zz' }));
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'Unknown Device' });
	});
});

describe('POST check-cart', () => {
	it('answers the decision', async () => {
		svc.runnerCheckCart.mockResolvedValue({ decision: 'fill', reason: null });
		const res = await call(checkCartRoute.POST, post('check-cart', { deviceId: 'd1', runId: 'r1', cart: 2, barcode: 'abc' }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ decision: 'fill', reason: null });
		expect(svc.runnerCheckCart).toHaveBeenCalledWith('d1', 'r1', 2, 'abc');
	});

	it('sends a non-string barcode as empty (an empty read)', async () => {
		svc.runnerCheckCart.mockResolvedValue({ decision: 'skip', reason: 'No Barcode' });
		await call(checkCartRoute.POST, post('check-cart', { deviceId: 'd1', runId: 'r1', cart: 1, barcode: 123 }));
		expect(svc.runnerCheckCart).toHaveBeenCalledWith('d1', 'r1', 1, '');
	});

	it('refuses a bad body with 400', async () => {
		const res = await call(checkCartRoute.POST, post('check-cart', '{'));
		expect(res.status).toBe(400);
		expect(svc.runnerCheckCart).not.toHaveBeenCalled();
	});

	it('passes the service’s refusal of a bad cart number through', async () => {
		svc.runnerCheckCart.mockRejectedValue(new StepProgramError(400, 'Bad Cart'));
		const res = await call(checkCartRoute.POST, post('check-cart', { deviceId: 'd1', runId: 'r1', cart: 'x', barcode: 'abc' }));
		expect(svc.runnerCheckCart).toHaveBeenCalledWith('d1', 'r1', NaN, 'abc');
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'Bad Cart' });
	});

	it('passes a 409 (run not active) through', async () => {
		svc.runnerCheckCart.mockRejectedValue(new StepProgramError(409, 'Run Not Active'));
		const res = await call(checkCartRoute.POST, post('check-cart', { deviceId: 'd1', runId: 'r1', cart: 1, barcode: 'abc' }));
		expect(res.status).toBe(409);
	});
});
