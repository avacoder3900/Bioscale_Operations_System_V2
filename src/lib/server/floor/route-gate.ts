/**
 * The step runner routes' one question to the floor: "can you answer this?".
 * Each returns a Response, or null for today's behaviour.
 *
 * With the local database switched off (not the floor, on Vercel, or no
 * FLOOR_MONGODB_URI) every function returns null after one env read, and the
 * floor's code is never loaded.
 *
 * On the floor a function never returns null (Read-Only Floor, 2026-12-11): when
 * the floor cannot answer (not ready, or an error that is not a refusal meant for
 * the runner) the request is relayed to the cloud's same route (relay.ts). The
 * floor never runs the route's direct-Atlas code. Events of a run with earlier
 * entries still in the outbox are refused with 503 instead, so the cloud never
 * gets them out of order.
 */
import { floorEnabled } from './config';
import { floorRuntimeRef } from './runtime-ref';
import { StepProgramError, isStepProgramError } from '$lib/server/step-program/errors';

type Handlers = typeof import('./handlers');
type Rt = import('./handlers').FloorRuntime;
type Relay = typeof import('./relay');

async function withFloor(route: string, fn: (h: Handlers, rt: Rt) => Promise<Response | null>, relay: (r: Relay, startedAt: number) => Promise<Response>): Promise<Response | null> {
	if (!floorEnabled()) return null;
	const startedAt = Date.now();
	try {
		const rt = await floorRuntimeRef();
		const r = rt ? await fn(await import('./handlers'), rt) : null;
		if (r) return r;
	} catch (e) {
		if (isStepProgramError(e)) throw e;
		console.warn(`[floor ${route}] relayed to the cloud:`, e instanceof Error ? e.message : e);
	}
	return relay(await import('./relay'), startedAt);
}

/** What is left of a long-poll's wait after the floor's own try. */
const leftOf = (waitMs: number, startedAt: number) => Math.max(0, Math.floor((Number(waitMs) || 0) - (Date.now() - startedAt)));

export const floorAssignment = (deviceId: string, waitMs: number, signal?: AbortSignal) =>
	withFloor(
		'assignment',
		(h, rt) => h.assignment(rt, deviceId, waitMs, signal),
		(r, at) => {
			const left = leftOf(waitMs, at);
			return r.relayToCloud('assignment', { method: 'GET', query: { deviceId, waitMs: left }, waitMs: left }, signal);
		}
	);

export const floorControl = (deviceId: string, runId: string, after: number, waitMs: number, signal?: AbortSignal) =>
	withFloor(
		'control',
		(h, rt) => h.control(rt, deviceId, runId, after, waitMs, signal),
		(r, at) => {
			const left = leftOf(waitMs, at);
			return r.relayToCloud('control', { method: 'GET', query: { deviceId, runId, after, waitMs: left }, waitMs: left }, signal);
		}
	);

/** `body`: the runner's request body as sent (relayed unchanged). */
export const floorCheckCart = (deviceId: string, runId: string, cart: number, barcode: string, body?: Record<string, unknown>) =>
	withFloor(
		'check-cart',
		(h, rt) => h.checkCart(rt, deviceId, runId, cart, barcode),
		(r) => r.relayToCloud('check-cart', { method: 'POST', body: body ?? { deviceId, runId, cart, barcode } })
	);

export const floorHeartbeat = (deviceId: string, body: Record<string, unknown>) =>
	withFloor(
		'heartbeat',
		(h, rt) => h.heartbeat(rt, deviceId, body),
		(r) => r.relayToCloud('heartbeat', { method: 'POST', body })
	);

/** `body`: the runner's request body as sent (relayed unchanged). */
export const floorEvents = (deviceId: string, runId: string, events: unknown, body?: Record<string, unknown>) =>
	withFloor(
		'events',
		(h, rt) => h.events(rt, deviceId, runId, events),
		async (r) => {
			// Earlier events of this run still waiting in the outbox: these must not reach the cloud first.
			const rt = await floorRuntimeRef();
			const { runScope } = await import('./outbox');
			if (runId && rt?.outbox?.hasPending(runScope(runId)) === true) throw new StepProgramError(503, 'Floor Outbox Unavailable');
			return r.relayToCloud('events', { method: 'POST', body: body ?? { deviceId, runId, events } });
		}
	);

/** GET /api/agent/floor/status. */
export async function floorStatus(): Promise<Record<string, unknown>> {
	if (!floorEnabled()) return { enabled: false };
	const rt = await floorRuntimeRef();
	return rt ? { ...(await rt.status()) } : { enabled: false };
}
