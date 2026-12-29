import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { RequestEvent } from '@sveltejs/kit';
import { configuredKey, sameKey } from '$lib/server/api-auth';
import { logMachineActivity } from '$lib/server/machine-actor';

type Env = Record<string, string | undefined>;

/** Audit identity of the Claude connector key (PRD 01 table 5.1). */
export const MCP_KEY_IDENTITY = 'mcp-connector';

/**
 * The day `/api/mcp` stops reading `?key=` (PRD 01 R13): 30 days after the
 * key-in-address route was removed on 2026-12-29. `MCP_QUERY_KEY_CUTOFF`
 * (an ISO date) can only bring the day FORWARD — a later date is ignored.
 */
export const QUERY_KEY_CUTOFF = '2027-01-28T00:00:00Z';

export function queryKeyAllowed(now: Date = new Date(), vars: Env = env): boolean {
	let cutoff = Date.parse(QUERY_KEY_CUTOFF);
	const override = Date.parse((vars.MCP_QUERY_KEY_CUTOFF ?? '').trim());
	if (Number.isFinite(override) && override < cutoff) cutoff = override;
	return now.getTime() < cutoff;
}

/**
 * Validates the MCP connector key for the /api/mcp endpoint.
 *
 * Accepts, in order of preference:
 *   - Authorization: Bearer <key>
 *   - x-api-key: <key>
 *   - ?key=<key> query parameter — DEPRECATED, read only until QUERY_KEY_CUTOFF; each use
 *     writes one MACHINE_WRITE audit row with detail 'query-key deprecated'.
 *
 * Compares against MCP_API_KEY only (PRD 01 R10). There is no fallback to
 * AGENT_API_KEY: the connector key is its own trust domain. Unset (or shorter
 * than 32 characters, or equal to another key) → 503.
 */
export async function requireMcpKey(
	event: Pick<RequestEvent, 'request' | 'url'>,
	vars: Env = env,
	now: Date = new Date()
): Promise<typeof MCP_KEY_IDENTITY> {
	const expected = configuredKey('MCP_API_KEY', vars);
	if (!expected) throw error(503, 'MCP key not configured');

	const bearer = /^Bearer\s+(\S+)$/i.exec((event.request.headers.get('authorization') ?? '').trim())?.[1];
	const header = bearer || event.request.headers.get('x-api-key');
	const query = header ? null : queryKeyAllowed(now, vars) ? event.url.searchParams.get('key') : null;
	const presented = header || query;

	if (!presented || !sameKey(presented, expected)) {
		throw error(401, 'Invalid or missing MCP key');
	}

	if (query) {
		await logMachineActivity({
			keyIdentity: MCP_KEY_IDENTITY,
			reportedActor: null,
			channel: 'mcp',
			tool: 'mcp_connect',
			path: event.url.pathname,
			method: event.request.method,
			ok: true,
			detail: 'query-key deprecated'
		});
	}
	return MCP_KEY_IDENTITY;
}
