import { describe, expect, it, vi } from 'vitest';
import type { StepRunView } from '$lib/server/step-program/service';
import {
	FLOOR_FRESH_MS,
	FLOOR_HELPER_URL,
	floorAction,
	floorCarriesRun,
	floorFetch,
	floorPollQuery,
	floorRunUsable,
	floorUser,
	mapFloorRun,
	sendFloorControl,
	withSentControl,
	type FloorRunResponse
} from './floor-path';

const cloud = (over: Partial<StepRunView> = {}): StepRunView => ({
	_id: 'run1',
	programId: 'p1',
	programName: 'B07 Line',
	robot: { _id: 'robot-b07', name: 'B07' },
	status: 'running',
	fluid: 'wax',
	carts: 3,
	cartOutcomes: [
		{ cart: 1, barcode: 'AAA', decision: 'fill', outcome: 'filled', decidedOnPi: true },
		{ cart: 2, barcode: 'BBB', decision: 'skip', outcome: null, checkDisagrees: { decision: 'fill', reason: 'x' } }
	],
	checkDisagreements: 1,
	current: { ot2: { stepId: 'ot2.a', label: 'Old OT-2' }, arm: { stepId: 'arm.a', label: 'Old Arm' } },
	control: null,
	lastEventAt: '2026-12-09T10:00:00.000Z',
	eventCount: 4,
	links: { arm: true, bims: true },
	error: null,
	pauseReason: null,
	startedBy: 'alejandro',
	startedAt: '2026-12-09T09:59:00.000Z',
	endedAt: null,
	waxRunId: 'wax1',
	waxSourceLot: 'WBC-001',
	...over
});

const T = Date.parse('2026-12-09T10:00:30.000Z');
const floor = (over: Partial<FloorRunResponse> = {}, state: Partial<NonNullable<FloorRunResponse['state']>> = {}): FloorRunResponse => ({
	state: {
		deviceId: 'ot2-b07',
		runId: 'run1',
		state: 'paused',
		reason: 'Operator Pause',
		controlSeq: 0,
		localControlSeq: 1,
		seq: 12,
		current: { ot2: { stepId: 'ot2.b', label: 'Aspirate' }, arm: null },
		carts: [
			{ cart: 2, barcode: 'BBB', decision: 'skip', outcome: 'skipped' },
			{ cart: 3, barcode: 'CCC', decision: 'fill', outcome: null, basis: { mode: 'prefetched' } }
		],
		version: '0.6.0',
		at: T,
		...state
	},
	controls: [{ seq: 1, action: 'pause', at: T - 1000, by: { _id: 'u1', username: 'alejandro' }, ackedAt: T - 500 }],
	updatedAt: T,
	receivedAt: T,
	now: T + 200,
	...over
});

describe('floorCarriesRun (path choice)', () => {
	const health = (runner: unknown) => ({ ok: true, version: '1.0.0', runner });
	it('takes the helper only when its runner is on this run and posted lately', () => {
		expect(floorCarriesRun(health({ deviceId: 'd', runId: 'run1', lastSeenAt: T, ageMs: 2000 }), 'run1', T)).toBe(true);
		expect(floorCarriesRun(health({ deviceId: 'd', runId: 'run2', lastSeenAt: T, ageMs: 0 }), 'run1', T)).toBe(false);
		expect(floorCarriesRun(health({ deviceId: 'd', runId: 'run1', lastSeenAt: T, ageMs: FLOOR_FRESH_MS + 1 }), 'run1', T)).toBe(false);
		expect(floorCarriesRun(health(null), 'run1', T)).toBe(false);
		expect(floorCarriesRun({ ok: false, runner: { runId: 'run1', lastSeenAt: T } }, 'run1', T)).toBe(false);
		expect(floorCarriesRun(null, 'run1', T)).toBe(false);
	});
	it('without ageMs it ages lastSeenAt on the same machine clock', () => {
		expect(floorCarriesRun(health({ runId: 'run1', lastSeenAt: T - 1000 }), 'run1', T)).toBe(true);
		expect(floorCarriesRun(health({ runId: 'run1', lastSeenAt: T - FLOOR_FRESH_MS - 1 }), 'run1', T)).toBe(false);
	});
});

describe('floorRunUsable (fallback to BIMS)', () => {
	it('a fresh answer for this run is used', () => {
		expect(floorRunUsable(floor(), 'run1')).toBe(true);
	});
	it('a runner silent on the helper falls back, unless the run has ended', () => {
		expect(floorRunUsable(floor({ receivedAt: T - FLOOR_FRESH_MS, now: T + 1 }), 'run1')).toBe(false);
		expect(floorRunUsable(floor({ receivedAt: T - FLOOR_FRESH_MS, now: T + 1 }, { state: 'stopped' }), 'run1')).toBe(true);
	});
	it('another run or no state falls back', () => {
		expect(floorRunUsable(floor({}, { runId: 'run2' }), 'run1')).toBe(false);
		expect(floorRunUsable(floor({ state: null }), 'run1')).toBe(false);
		expect(floorRunUsable(null, 'run1')).toBe(false);
	});
});

describe('mapFloorRun', () => {
	it('lays the live fields over BIMS and keeps the rest', () => {
		const v = mapFloorRun(cloud(), floor());
		expect(v.status).toBe('paused');
		expect(v.current.ot2).toEqual({ stepId: 'ot2.b', label: 'Aspirate' });
		// The helper has no arm step yet: BIMS's stays.
		expect(v.current.arm).toEqual({ stepId: 'arm.a', label: 'Old Arm' });
		expect(v.cartOutcomes).toEqual([
			{ cart: 1, barcode: 'AAA', decision: 'fill', outcome: 'filled', decidedOnPi: true },
			{ cart: 2, barcode: 'BBB', decision: 'skip', outcome: 'skipped', checkDisagrees: { decision: 'fill', reason: 'x' } },
			{ cart: 3, barcode: 'CCC', decision: 'fill', outcome: null, decidedOnPi: true }
		]);
		expect(v.control).toEqual({ seq: 1, action: 'pause', acked: true });
		expect(v.lastEventAt).toBe(new Date(T).toISOString());
		for (const k of ['_id', 'programName', 'robot', 'carts', 'links', 'startedBy', 'startedAt', 'waxRunId', 'waxSourceLot', 'checkDisagreements', 'fluid', 'eventCount'] as const) {
			expect(v[k]).toEqual(cloud()[k]);
		}
		expect(v.endedAt).toBeNull();
		expect(v.error).toBeNull();
	});
	it('the pause reason the helper has, only while paused', () => {
		expect(mapFloorRun(cloud(), floor({}, { reason: 'No Tip Detected' })).pauseReason).toBe('No Tip Detected');
		expect(mapFloorRun(cloud({ pauseReason: 'No Tip Detected' }), floor({}, { reason: null })).pauseReason).toBe('No Tip Detected');
		expect(mapFloorRun(cloud({ pauseReason: 'No Tip Detected' }), floor({}, { state: 'running', reason: null })).pauseReason).toBeNull();
	});

	it('a pending control shows, local or BIMS', () => {
		const pending = floor({ controls: [{ seq: 2, action: 'retryTip:C4', at: T, by: { username: 'a' }, ackedAt: null }] });
		expect(mapFloorRun(cloud(), pending).control).toEqual({ seq: 2, action: 'retryTip:C4', acked: false });
		const cloudPending = cloud({ control: { seq: 7, action: 'stop', acked: false } });
		expect(mapFloorRun(cloudPending, floor()).control).toEqual({ seq: 7, action: 'stop', acked: false });
		expect(mapFloorRun(cloud({ control: { seq: 7, action: 'stop', acked: true } }), floor({ controls: [] })).control).toEqual({ seq: 7, action: 'stop', acked: true });
	});
	it('an end the helper heard first: status, end time, and a failed reason as the error', () => {
		const v = mapFloorRun(cloud(), floor({}, { state: 'failed', reason: 'Tip Not Found' }));
		expect(v.status).toBe('failed');
		expect(v.endedAt).toBe(new Date(T).toISOString());
		expect(v.error).toBe('Tip Not Found');
		expect(mapFloorRun(cloud({ error: 'BIMS Error' }), floor({}, { state: 'failed', reason: 'x' })).error).toBe('BIMS Error');
	});
	it('BIMS wins whole when it has ended the run, and for another run or an unknown state', () => {
		const ended = cloud({ status: 'failed', error: 'Recover' });
		expect(mapFloorRun(ended, floor())).toBe(ended);
		const c = cloud();
		expect(mapFloorRun(c, floor({}, { runId: 'run2' }))).toBe(c);
		expect(mapFloorRun(c, null)).toBe(c);
		expect(mapFloorRun(c, floor({}, { state: 'idle' })).status).toBe('running');
	});
	it('an older helper answer never moves lastEventAt back', () => {
		const v = mapFloorRun(cloud({ lastEventAt: '2026-12-09T11:00:00.000Z' }), floor());
		expect(v.lastEventAt).toBe('2026-12-09T11:00:00.000Z');
	});
});

describe('small helpers', () => {
	it('floorPollQuery', () => {
		expect(floorPollQuery(null, 10000)).toBe('waitMs=10000');
		expect(floorPollQuery(floor(), 10000)).toBe(`after=12&since=${T}&waitMs=10000`);
	});
	it('floorUser', () => {
		expect(floorUser({ user: { _id: 'u1', username: 'alejandro', roles: [] } })).toEqual({ _id: 'u1', username: 'alejandro' });
		expect(floorUser({})).toBeNull();
		expect(floorUser({ user: { _id: '', username: 'x' } })).toBeNull();
	});
	it('floorAction', () => {
		expect(floorAction('retryTip', 'C4')).toBe('retryTip:C4');
		expect(floorAction('stop')).toBe('stop');
	});
	it('withSentControl adds a pending control once', () => {
		const f = withSentControl(floor(), 2, 'stop', { _id: 'u1', username: 'a' }, T);
		expect(f.controls.map((c) => [c.seq, c.ackedAt])).toEqual([[1, T - 500], [2, null]]);
		expect(withSentControl(f, 2, 'stop', { _id: 'u1', username: 'a' }, T)).toBe(f);
		expect(mapFloorRun(cloud(), f).control).toEqual({ seq: 2, action: 'stop', acked: false });
	});
});

describe('floorFetch / sendFloorControl', () => {
	const res = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status });
	it('posts the control with the user and reads the seq', async () => {
		const f = vi.fn(async () => res(200, { seq: 3 }));
		const r = await sendFloorControl(f as unknown as typeof fetch, 'run 1', 'pause', { _id: 'u1', username: 'a' });
		expect(r).toEqual({ result: 'sent', seq: 3 });
		const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(`${FLOOR_HELPER_URL}/run/run%201/control`);
		expect(init.method).toBe('POST');
		expect(JSON.parse(String(init.body))).toEqual({ action: 'pause', by: { _id: 'u1', username: 'a' } });
		expect(init.credentials).toBe('omit');
	});
	it('a refusal comes back as its text', async () => {
		const f = vi.fn(async () => res(409, { error: 'Pause Already Sent' }));
		expect(await sendFloorControl(f as unknown as typeof fetch, 'run1', 'pause', { _id: 'u1', username: 'a' })).toEqual({ result: 'refused', error: 'Pause Already Sent' });
	});
	it('no helper, an unknown run, or a hang is unreachable (BIMS takes it)', async () => {
		const down = vi.fn(async () => {
			throw new TypeError('Failed to fetch');
		});
		expect(await sendFloorControl(down as unknown as typeof fetch, 'run1', 'stop', { _id: 'u1', username: 'a' })).toEqual({ result: 'unreachable' });
		const missing = vi.fn(async () => res(404, { error: 'Run Not Found' }));
		expect(await sendFloorControl(missing as unknown as typeof fetch, 'run1', 'stop', { _id: 'u1', username: 'a' })).toEqual({ result: 'unreachable' });
		const hang = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_r, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))));
		expect(await sendFloorControl(hang as unknown as typeof fetch, 'run1', 'stop', { _id: 'u1', username: 'a' }, 20)).toEqual({ result: 'unreachable' });
	});
	it('floorFetch never throws and passes 204 as no body', async () => {
		const f = vi.fn(async () => res(204, null));
		expect(await floorFetch(f as unknown as typeof fetch, '/health', { timeoutMs: 100 })).toEqual({ ok: true, status: 204, body: null });
	});
});
