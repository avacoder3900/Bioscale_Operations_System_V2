/**
 * The floor's calls to the cloud BIMS (FLOOR_CLOUD_URL): the step runner's own
 * routes, unchanged, with the agent key the runner uses. Never logs the key.
 */
import type { FloorConfig } from './config';

export const RUNNER_PATH = '/api/agent/step-runner';
/** Phase 3: the cloud's lease, sync and request routes (FLOOR_SYNC_KEY). */
export const FLOOR_PATH = '/api/agent/floor';
/** A forward that takes longer than this is retried. */
export const CLOUD_TIMEOUT_MS = 30_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface CloudAnswer {
	/** HTTP status; null when the call never got an answer (network, timeout). */
	status: number | null;
	body: unknown;
	error: string | null;
}

/** A refusal that sending again will not change: a 4xx other than 401 (key), 408 (timeout) and 429 (busy). */
export function isPermanent(status: number | null): boolean {
	return status !== null && status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
}

export const isOk = (status: number | null): boolean => status !== null && status >= 200 && status < 300;

/** `p`, or a 'Cloud Too Slow' rejection after `ms` (p itself keeps running). */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const t = setTimeout(() => reject(new Error('Cloud Too Slow')), ms);
		p.then(
			(v) => {
				clearTimeout(t);
				resolve(v);
			},
			(e) => {
				clearTimeout(t);
				reject(e);
			}
		);
	});
}

const queryOf = (query: Record<string, string | number>) => new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));

export class CloudClient {
	/** When the cloud last answered anything (any status): the floor's "online" signal. */
	lastAnswerAt = 0;
	/** When a call last got no answer at all (network, timeout). */
	lastFailAt = 0;
	private lastCallFailed = false;

	/** True when the newest call got no answer and that was within `windowMs`: the cloud is thought down. */
	recentlyDown(windowMs = 60_000): boolean {
		return this.lastCallFailed && this.now() - this.lastFailAt <= windowMs;
	}

	constructor(
		private readonly cfg: Pick<FloorConfig, 'cloudUrl' | 'agentKey'> & { syncKey?: string },
		private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
		private readonly now: () => number = Date.now
	) {}

	async call(method: 'GET' | 'POST', path: string, body?: unknown, keyHeader: Record<string, string> = { 'x-agent-api-key': this.cfg.agentKey }): Promise<CloudAnswer> {
		try {
			const res = await this.fetchImpl(`${this.cfg.cloudUrl}${path}`, {
				method,
				headers: { ...keyHeader, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS)
			});
			this.lastAnswerAt = this.now();
			this.lastCallFailed = false;
			const text = await res.text();
			let parsed: unknown = null;
			if (text) {
				try {
					parsed = JSON.parse(text);
				} catch {
					parsed = text.slice(0, 300);
				}
			}
			const error = isOk(res.status) ? null : String((parsed as { error?: unknown })?.error ?? `HTTP ${res.status}`).slice(0, 300);
			return { status: res.status, body: parsed, error };
		} catch (e) {
			this.lastFailAt = this.now();
			this.lastCallFailed = true;
			return { status: null, body: null, error: e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300) };
		}
	}

	post(route: string, body: unknown): Promise<CloudAnswer> {
		return this.call('POST', `${RUNNER_PATH}/${route}`, body);
	}

	get(route: string, query: Record<string, string | number>): Promise<CloudAnswer> {
		return this.call('GET', `${RUNNER_PATH}/${route}?${queryOf(query)}`);
	}

	private floorKey(): Record<string, string> {
		// PRD 01 R14: the floor key only. No fallback to the agent key; unset → the cloud answers 401.
		return { 'x-floor-sync-key': this.cfg.syncKey ?? '' };
	}

	/** POST /api/agent/floor/<route> with the floor sync key. */
	floorPost(route: string, body: unknown): Promise<CloudAnswer> {
		return this.call('POST', `${FLOOR_PATH}/${route}`, body, this.floorKey());
	}

	/** GET /api/agent/floor/<route> with the floor sync key. */
	floorGet(route: string, query: Record<string, string | number>): Promise<CloudAnswer> {
		return this.call('GET', `${FLOOR_PATH}/${route}?${queryOf(query)}`, undefined, this.floorKey());
	}
}
