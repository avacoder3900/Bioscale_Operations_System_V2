/**
 * Agent API key check (PRD 01 — key-caller lockdown, R9 and R11).
 *
 * One identity per key. The identity is what the audit log records as `keyIdentity`:
 *
 *   AGENT_API_KEY      → 'agent-shared'    scripts, bridges, legacy agents
 *   MCP_INTERNAL_KEY   → 'mcp-connector'   the MCP server calling the agent API on this same
 *                                          deployment; only with header `x-bims-internal: mcp`
 *                                          and only when the request did not come through a proxy
 *
 * Rules for every key (the pattern in `bims-api/auth.ts`):
 *   - a value shorter than MIN_KEY_LENGTH is treated as unset, so a placeholder is never a key;
 *   - two key variables set to the same value are both treated as unset;
 *   - SHA-256 digests are compared with `timingSafeEqual`, so neither the length nor the
 *     content of the expected key leaks through timing.
 *
 * Accepts: x-api-key, x-agent-api-key, or Authorization: Bearer <key>.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';

type Env = Record<string, string | undefined>;

export const MIN_KEY_LENGTH = 32;

/** Every machine key of BIMS that must be distinct from the others (PRD 01 table 5.1). */
export const KEY_ENV_NAMES = [
	'AGENT_API_KEY',
	'MCP_API_KEY',
	'MCP_INTERNAL_KEY',
	'HUB_RUNNER_KEY',
	'FLOOR_SYNC_KEY',
	'CRON_SECRET'
] as const;
export type KeyEnvName = (typeof KEY_ENV_NAMES)[number];

export type KeyIdentity = 'agent-shared' | 'mcp-connector';

/** Header the MCP server sets on its own calls to the agent API. */
export const INTERNAL_HEADER = 'x-bims-internal';
export const INTERNAL_MCP = 'mcp';

const UNAUTHORIZED = 'Invalid or missing API key';

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Constant-time string comparison over SHA-256 digests. */
export function sameKey(presented: string, expected: string): boolean {
	return timingSafeEqual(digest(presented), digest(expected));
}

const warned = new Set<string>();
function warnOnce(name: string, why: string): void {
	const k = `${name}:${why}`;
	if (warned.has(k)) return;
	warned.add(k);
	// The variable NAME only — never the value.
	console.warn(`[api-auth] ${name} is set but ignored: ${why}. It is treated as unset.`);
}

/**
 * The usable value of a key variable, or '' when it is unset, shorter than
 * MIN_KEY_LENGTH, or equal to another key variable.
 */
export function configuredKey(name: KeyEnvName, vars: Env = env): string {
	const value = (vars[name] ?? '').trim();
	if (!value) return '';
	if (value.length < MIN_KEY_LENGTH) {
		warnOnce(name, `shorter than ${MIN_KEY_LENGTH} characters`);
		return '';
	}
	for (const other of KEY_ENV_NAMES) {
		if (other !== name && (vars[other] ?? '').trim() === value) {
			warnOnce(name, `same value as ${other}`);
			return '';
		}
	}
	return value;
}

/** The key a request presents, or null. Header order is the one callers have always used. */
export function presentedKey(request: Request): string | null {
	const bearer = /^Bearer\s+(\S+)$/i.exec((request.headers.get('authorization') ?? '').trim());
	return request.headers.get('x-api-key') || request.headers.get('x-agent-api-key') || bearer?.[1] || null;
}

/** True when the request carries anything that looks like key material (valid or not). */
export function hasKeyHeader(request: Request): boolean {
	return Boolean(
		request.headers.get('x-api-key') ||
			request.headers.get('x-agent-api-key') ||
			request.headers.get('authorization') ||
			request.headers.get(INTERNAL_HEADER)
	);
}

/** Headers a proxy or edge adds to a request from outside. SvelteKit's `event.fetch` adds none. */
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'x-vercel-id', 'forwarded', 'via', 'cf-connecting-ip'];

/**
 * True when the request is the deployment calling itself through `event.fetch`:
 * it names itself with `x-bims-internal: mcp`, carries no forwarding header (every
 * request that reaches Vercel from outside carries `x-forwarded-for` and
 * `x-vercel-id`), and, when an Origin header is present, it is this host.
 */
export function isInternalMcpCall(request: Request): boolean {
	if (request.headers.get(INTERNAL_HEADER) !== INTERNAL_MCP) return false;
	if (FORWARDING_HEADERS.some((h) => request.headers.has(h))) return false;
	const origin = request.headers.get('origin');
	if (origin) {
		try {
			if (new URL(origin).host !== new URL(request.url).host) return false;
		} catch {
			return false;
		}
	}
	return true;
}

/**
 * Which key the request presents: its audit identity, or null when it presents
 * no key, an unknown key, or the internal key from outside.
 */
export function identifyAgentKey(request: Request, vars: Env = env): KeyIdentity | null {
	const key = presentedKey(request);
	if (!key) return null;
	const given = digest(key);
	const agent = configuredKey('AGENT_API_KEY', vars);
	const internal = configuredKey('MCP_INTERNAL_KEY', vars);
	// Both comparisons always run, so the answer's timing does not say which key matched.
	const isAgent = agent ? timingSafeEqual(given, digest(agent)) : false;
	const isInternal = internal ? timingSafeEqual(given, digest(internal)) : false;
	const claimsInternal = request.headers.has(INTERNAL_HEADER);
	if (isInternal) return isInternalMcpCall(request) ? 'mcp-connector' : null;
	// The agent key never rides on a call that claims to be internal.
	if (isAgent && !claimsInternal) return 'agent-shared';
	return null;
}

/**
 * Validates the agent API key from request headers and returns the key identity.
 * Throws 401 when the key is missing or wrong.
 */
export function requireAgentApiKey(request: Request, vars: Env = env): KeyIdentity {
	const identity = identifyAgentKey(request, vars);
	if (!identity) throw error(401, UNAUTHORIZED);
	return identity;
}

/**
 * Boolean variant for dual-mode endpoints (agent key OR session auth).
 */
export function isAgentApiKey(request: Request): boolean {
	return identifyAgentKey(request) !== null;
}
