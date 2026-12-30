/**
 * PRD 01 R10 / R13 — the connector key for /api/mcp. No DB, no server.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, activity: [] as any[] }));
vi.mock('$env/dynamic/private', () => ({ env: h.env }));
vi.mock('$lib/server/machine-actor', () => ({
	logMachineActivity: async (row: any) => {
		h.activity.push(row);
	}
}));

import { QUERY_KEY_CUTOFF, queryKeyAllowed, requireMcpKey } from './auth';

// Placeholders, 32+ characters. Not keys.
const MCP = 'unit-mcp-placeholder-' + 'd4'.repeat(10);
const AGENT = 'unit-agent-placeholder-' + 'a1'.repeat(10);
const BEFORE = new Date('2027-01-10T00:00:00Z');
const AFTER = new Date('2027-01-28T00:00:01Z');

function ev(headers: Record<string, string> = {}, query = '') {
	const url = new URL(`https://bims.test/api/mcp${query}`);
	return { request: new Request(url, { method: 'POST', headers }), url };
}
async function status(e: ReturnType<typeof ev>, vars: Record<string, string | undefined>, now = BEFORE) {
	try {
		await requireMcpKey(e, vars, now);
		return 200;
	} catch (err: any) {
		return err?.status;
	}
}

beforeEach(() => {
	h.activity.length = 0;
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('requireMcpKey', () => {
	const vars = { MCP_API_KEY: MCP, AGENT_API_KEY: AGENT };

	it('accepts MCP_API_KEY as Bearer or x-api-key and names the identity', async () => {
		expect(await requireMcpKey(ev({ authorization: `Bearer ${MCP}` }), vars, BEFORE)).toBe('mcp-connector');
		expect(await status(ev({ 'x-api-key': MCP }), vars)).toBe(200);
		expect(h.activity).toHaveLength(0);
	});

	it('AGENT_API_KEY is not a connector key: 401 in every form', async () => {
		expect(await status(ev({ authorization: `Bearer ${AGENT}` }), vars)).toBe(401);
		expect(await status(ev({ 'x-api-key': AGENT }), vars)).toBe(401);
		expect(await status(ev({}, `?key=${AGENT}`), vars)).toBe(401);
		expect(await status(ev(), vars)).toBe(401);
	});

	it('no fallback: MCP_API_KEY unset → 503 even when the agent key is presented', async () => {
		expect(await status(ev({ authorization: `Bearer ${AGENT}` }), { AGENT_API_KEY: AGENT })).toBe(503);
		expect(await status(ev({ authorization: 'Bearer short' }), { MCP_API_KEY: 'short' })).toBe(503);
		// Equal to the agent key → both unset.
		expect(await status(ev({ authorization: `Bearer ${AGENT}` }), { MCP_API_KEY: AGENT, AGENT_API_KEY: AGENT })).toBe(503);
	});

	it('?key= works until the cut-off and writes one "query-key deprecated" audit row each time', async () => {
		expect(await status(ev({}, `?key=${MCP}`), vars, BEFORE)).toBe(200);
		expect(h.activity).toHaveLength(1);
		expect(h.activity[0]).toMatchObject({ keyIdentity: 'mcp-connector', channel: 'mcp', ok: true, detail: 'query-key deprecated' });
		expect(JSON.stringify(h.activity[0])).not.toContain(MCP);
	});

	it('?key= is not read after the cut-off; a header key still works', async () => {
		expect(await status(ev({}, `?key=${MCP}`), vars, AFTER)).toBe(401);
		expect(await status(ev({ authorization: `Bearer ${MCP}` }, `?key=${MCP}`), vars, AFTER)).toBe(200);
		expect(h.activity).toHaveLength(0);
	});

	it('the cut-off is 30 days after 2026-12-29 and an override can only bring it forward', () => {
		expect(QUERY_KEY_CUTOFF).toBe('2027-01-28T00:00:00Z');
		expect(queryKeyAllowed(BEFORE, {})).toBe(true);
		expect(queryKeyAllowed(AFTER, {})).toBe(false);
		expect(queryKeyAllowed(BEFORE, { MCP_QUERY_KEY_CUTOFF: '2027-01-01' })).toBe(false);
		expect(queryKeyAllowed(AFTER, { MCP_QUERY_KEY_CUTOFF: '2028-01-01' })).toBe(false);
	});
});
