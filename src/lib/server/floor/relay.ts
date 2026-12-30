/**
 * The step runner routes on the floor when the floor itself cannot answer
 * (Read-Only Floor, 2026-12-11): the request goes to the cloud's same route over
 * HTTPS, with the runner's agent key and the same query or body, and the cloud's
 * status and body come back unchanged. The floor never writes Atlas for the runner.
 *
 * Loaded only on the floor (route-gate.ts imports it after floorEnabled()).
 */
import { json } from '@sveltejs/kit';
import { clampWait } from '$lib/server/step-program/common';
import { floorConfig } from './config';
import { RUNNER_PATH, type FetchLike } from './cloud';

/** A relay that is not a long-poll gives up after this long. */
export const RELAY_TIMEOUT_MS = 30_000;
/** A long-poll relay waits its waitMs plus this long. */
export const RELAY_MARGIN_MS = 15_000;
export const CLOUD_NOT_REACHABLE = 'Cloud Not Reachable';
export const CLOUD_URL_NOT_HTTPS = 'Cloud Url Not Https';

export type RunnerRoute = 'assignment' | 'control' | 'check-cart' | 'heartbeat' | 'events';

export type RelayRequest =
	| { method: 'GET'; query: Record<string, string | number>; waitMs: number }
	| { method: 'POST'; body: unknown };

/** True for an https URL, or http to this machine (a local test cloud). Keys and passwords only go to these. */
export function secureCloudUrl(url: string): boolean {
	try {
		const u = new URL(url);
		if (u.protocol === 'https:') return true;
		return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
	} catch {
		return false;
	}
}

/** The time out for a relay: a long-poll's wait plus a margin, else RELAY_TIMEOUT_MS. */
export const relayTimeoutOf = (req: RelayRequest): number => (req.method === 'GET' ? clampWait(req.waitMs) + RELAY_MARGIN_MS : RELAY_TIMEOUT_MS);

function anySignal(signals: AbortSignal[]): AbortSignal {
	const any = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
	if (any) return any(signals);
	const c = new AbortController();
	for (const s of signals) {
		if (s.aborted) c.abort();
		else s.addEventListener('abort', () => c.abort(), { once: true });
	}
	return c.signal;
}

/** The cloud's answer as the runner gets it: same status, same body. */
async function passThrough(res: Response): Promise<Response> {
	if (res.status === 204 || res.status === 205 || res.status === 304) return new Response(null, { status: res.status });
	const headers: Record<string, string> = { 'content-type': res.headers.get('content-type') || 'application/json' };
	const retry = res.headers.get('retry-after');
	if (retry) headers['retry-after'] = retry;
	return new Response(await res.text(), { status: res.status, headers });
}

/**
 * Sends the runner's request to the cloud's same route. A cloud that does not
 * answer gets 503 (the runner tries again); a runner that hung up gets 204.
 */
export async function relayToCloud(route: RunnerRoute, req: RelayRequest, signal?: AbortSignal, fetchImpl: FetchLike = (u, i) => fetch(u, i)): Promise<Response> {
	const cfg = floorConfig();
	if (!cfg) return json({ error: CLOUD_NOT_REACHABLE }, { status: 503 });
	if (!secureCloudUrl(cfg.cloudUrl)) {
		console.warn(`[floor relay ${route}] FLOOR_CLOUD_URL is not https; not sent`);
		return json({ error: CLOUD_URL_NOT_HTTPS }, { status: 503 });
	}
	const qs = req.method === 'GET' ? `?${new URLSearchParams(Object.entries(req.query).map(([k, v]) => [k, String(v)]))}` : '';
	const signals = [AbortSignal.timeout(relayTimeoutOf(req)), ...(signal ? [signal] : [])];
	try {
		const res = await fetchImpl(`${cfg.cloudUrl}${RUNNER_PATH}/${route}${qs}`, {
			method: req.method,
			headers: { 'x-agent-api-key': cfg.agentKey, ...(req.method === 'POST' ? { 'content-type': 'application/json' } : {}) },
			...(req.method === 'POST' ? { body: JSON.stringify(req.body ?? {}) } : {}),
			signal: anySignal(signals)
		});
		return await passThrough(res);
	} catch (e) {
		if (signal?.aborted) return new Response(null, { status: 204 });
		console.warn(`[floor relay ${route}] cloud did not answer:`, e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200));
		return json({ error: CLOUD_NOT_REACHABLE }, { status: 503 });
	}
}
