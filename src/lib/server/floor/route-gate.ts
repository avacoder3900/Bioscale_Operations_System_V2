/**
 * The step runner routes' one question to the floor: "can you answer this?".
 * Each returns a Response, or null for today's behaviour.
 *
 * With the local database switched off (not the floor, on Vercel, or no
 * FLOOR_MONGODB_URI) every function returns null after one env read, and the
 * floor's code is never loaded.
 *
 * A floor error that is not a refusal meant for the runner falls back too: the
 * runner is never failed because the floor is not ready.
 */
import { floorEnabled } from './config';
import { StepProgramError } from '$lib/server/step-program/service';

type Handlers = typeof import('./handlers');
type Rt = import('./handlers').FloorRuntime;

async function withFloor(route: string, fn: (h: Handlers, rt: Rt) => Promise<Response | null>): Promise<Response | null> {
	if (!floorEnabled()) return null;
	try {
		const rt = (await import('./runtime')).floorRuntime();
		if (!rt) return null;
		return await fn(await import('./handlers'), rt);
	} catch (e) {
		if (e instanceof StepProgramError) throw e;
		console.warn(`[floor ${route}] falling back to the cloud:`, e instanceof Error ? e.message : e);
		return null;
	}
}

export const floorAssignment = (deviceId: string, waitMs: number, signal?: AbortSignal) =>
	withFloor('assignment', (h, rt) => h.assignment(rt, deviceId, waitMs, signal));

export const floorControl = (deviceId: string, runId: string, after: number, waitMs: number, signal?: AbortSignal) =>
	withFloor('control', (h, rt) => h.control(rt, deviceId, runId, after, waitMs, signal));

export const floorCheckCart = (deviceId: string, runId: string, cart: number, barcode: string) =>
	withFloor('check-cart', (h, rt) => h.checkCart(rt, deviceId, runId, cart, barcode));

export const floorHeartbeat = (deviceId: string, body: Record<string, unknown>) => withFloor('heartbeat', (h, rt) => h.heartbeat(rt, deviceId, body));

export const floorEvents = (deviceId: string, runId: string, events: unknown) => withFloor('events', (h, rt) => h.events(rt, deviceId, runId, events));

/** GET /api/agent/floor/status. */
export async function floorStatus(): Promise<Record<string, unknown>> {
	if (!floorEnabled()) return { enabled: false };
	const rt = (await import('./runtime')).floorRuntime();
	return rt ? { ...(await rt.status()) } : { enabled: false };
}
