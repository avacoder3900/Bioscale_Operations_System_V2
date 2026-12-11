/**
 * The key for the cloud's floor routes (/api/agent/floor/lease, /sync, /requests).
 *
 * FLOOR_SYNC_KEY when it is set: a key only the floor holds, and that works only
 * here, so rotating it never touches the Vercel agent keys (LOCAL-FIRST-1-C,
 * Security). Unset: AGENT_API_KEY, so the floor works before a separate key is
 * made. Sent as `x-floor-sync-key` (or the agent key headers). Timing-safe.
 */
import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';

type Env = Record<string, string | undefined>;

/** The key these routes accept: FLOOR_SYNC_KEY, else AGENT_API_KEY; '' when neither is set. */
export function floorSyncKey(e: Env = env): string {
	return (e.FLOOR_SYNC_KEY ?? '').trim() || (e.AGENT_API_KEY ?? '').trim();
}

function same(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let mismatch = 0;
	for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return mismatch === 0;
}

/** True when the request carries the floor key. */
export function isFloorSyncKey(request: Request, e: Env = env): boolean {
	const expected = floorSyncKey(e);
	const key = request.headers.get('x-floor-sync-key') || request.headers.get('x-agent-api-key') || request.headers.get('x-api-key') || '';
	return !!expected && !!key && same(key, expected);
}

/** Throws 401 unless the request carries the floor key. */
export function requireFloorSyncKey(request: Request, e: Env = env): void {
	if (!isFloorSyncKey(request, e)) throw error(401, 'Invalid or missing floor key');
}
