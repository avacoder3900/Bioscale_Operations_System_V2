/**
 * Runner auth for /api/hub/runner/*: `Authorization: Bearer <HUB_RUNNER_KEY>` plus
 * `X-Hub-Runner-Id`. The key comes from the environment and is compared in constant
 * time. No key configured → 503 (the routes are closed, not open). Cookies are never
 * looked at here: a browser session cannot call the runner API.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { env } from '$env/dynamic/private';

export type RunnerAuth =
	| { ok: true; runnerId: string }
	| { ok: false; status: 401 | 503; error: string };

/** Constant-time string compare (hashes first, so length does not leak either). */
export function safeEqual(a: string, b: string): boolean {
	const ha = createHash('sha256').update(a).digest();
	const hb = createHash('sha256').update(b).digest();
	return timingSafeEqual(ha, hb);
}

const RUNNER_ID = /^[A-Za-z0-9._-]{1,64}$/;
const USERNAME = /^[A-Za-z0-9._-]{1,64}$/;
/** `forUsername` in a claim body (per-person runners). Anything malformed is ignored. */
export const cleanForUsername = (v: unknown): string | null => (typeof v === 'string' && USERNAME.test(v) ? v : null);

export function checkRunnerAuth(headers: Headers, expectedKey: string | undefined | null): RunnerAuth {
	if (!expectedKey) return { ok: false, status: 503, error: 'Runner key not configured.' };
	const header = headers.get('authorization') ?? '';
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	if (!match || !safeEqual(match[1].trim(), expectedKey)) return { ok: false, status: 401, error: 'Unauthorized' };
	const runnerId = (headers.get('x-hub-runner-id') ?? '').trim();
	if (!RUNNER_ID.test(runnerId)) return { ok: false, status: 401, error: 'Unauthorized' }; // PRD 07 R11: a missing or malformed id is a 401
	return { ok: true, runnerId };
}

export function authenticateRunner(request: Request): RunnerAuth {
	return checkRunnerAuth(request.headers, env.HUB_RUNNER_KEY || process.env.HUB_RUNNER_KEY);
}
