/**
 * PRD 01 R9 / R11 — the agent key check. No DB, no server.
 * Run: npm run test:unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: h.env }));

import {
	configuredKey,
	identifyAgentKey,
	isAgentApiKey,
	isInternalMcpCall,
	MIN_KEY_LENGTH,
	presentedKey,
	requireAgentApiKey
} from './api-auth';

// Placeholders, 32+ characters so the check accepts them. Not keys.
const AGENT = 'unit-agent-placeholder-' + 'a1'.repeat(10);
const INTERNAL = 'unit-internal-placeholder-' + 'b2'.repeat(10);
const OTHER = 'unit-other-placeholder-' + 'c3'.repeat(10);

function setEnv(vars: Record<string, string | undefined>) {
	for (const k of Object.keys(h.env)) delete h.env[k];
	Object.assign(h.env, vars);
}
const req = (headers: Record<string, string> = {}, url = 'https://bims.test/api/agent/health') =>
	new Request(url, { headers });
const status = (fn: () => unknown) => {
	try {
		fn();
		return 200;
	} catch (e: any) {
		return e?.status;
	}
};

beforeEach(() => {
	setEnv({ AGENT_API_KEY: AGENT, MCP_INTERNAL_KEY: INTERNAL });
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('requireAgentApiKey', () => {
	it('accepts the agent key in each of the three headers and returns its identity', () => {
		expect(requireAgentApiKey(req({ 'x-api-key': AGENT }))).toBe('agent-shared');
		expect(requireAgentApiKey(req({ 'x-agent-api-key': AGENT }))).toBe('agent-shared');
		expect(requireAgentApiKey(req({ authorization: `Bearer ${AGENT}` }))).toBe('agent-shared');
		expect(isAgentApiKey(req({ 'x-api-key': AGENT }))).toBe(true);
	});

	it('401 for no key, a wrong key, a prefix of the key and a longer key', () => {
		expect(status(() => requireAgentApiKey(req()))).toBe(401);
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': OTHER })))).toBe(401);
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': AGENT.slice(0, -1) })))).toBe(401);
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': AGENT + 'x' })))).toBe(401);
		expect(isAgentApiKey(req({ 'x-api-key': OTHER }))).toBe(false);
	});

	it('an unset key accepts nothing, not even an empty header', () => {
		setEnv({});
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': '' })))).toBe(401);
		expect(status(() => requireAgentApiKey(req({ authorization: 'Bearer ' })))).toBe(401);
	});

	it(`a key shorter than ${MIN_KEY_LENGTH} characters is treated as unset`, () => {
		const short = 'short-key-0123456789';
		setEnv({ AGENT_API_KEY: short });
		expect(configuredKey('AGENT_API_KEY')).toBe('');
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': short })))).toBe(401);
	});

	it('two key variables with the same value are both treated as unset', () => {
		for (const other of ['MCP_API_KEY', 'MCP_INTERNAL_KEY', 'HUB_RUNNER_KEY', 'FLOOR_SYNC_KEY', 'CRON_SECRET']) {
			setEnv({ AGENT_API_KEY: AGENT, [other]: AGENT });
			expect(configuredKey('AGENT_API_KEY')).toBe('');
			expect(status(() => requireAgentApiKey(req({ 'x-api-key': AGENT })))).toBe(401);
		}
	});

	it('the ignored-key warning names the variable and never the value', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const short = 'short-value-never-logged';
		setEnv({ MCP_API_KEY: short });
		configuredKey('MCP_API_KEY');
		const text = warn.mock.calls.flat().join('\n');
		expect(text).not.toContain(short);
	});

	it('presentedKey reads x-api-key first, then x-agent-api-key, then Bearer', () => {
		expect(presentedKey(req({ 'x-api-key': 'a', 'x-agent-api-key': 'b', authorization: 'Bearer c' }))).toBe('a');
		expect(presentedKey(req({ 'x-agent-api-key': 'b', authorization: 'Bearer c' }))).toBe('b');
		expect(presentedKey(req({ authorization: 'Bearer c' }))).toBe('c');
		expect(presentedKey(req({ authorization: 'Basic abc' }))).toBeNull();
	});
});

describe('MCP_INTERNAL_KEY — only the deployment calling itself', () => {
	const internal = { 'x-api-key': INTERNAL, 'x-bims-internal': 'mcp' };

	it('accepted with x-bims-internal: mcp', () => {
		expect(requireAgentApiKey(req(internal))).toBe('mcp-connector');
		// event.fetch copies the outer request's Authorization header; x-api-key still wins.
		expect(requireAgentApiKey(req({ ...internal, authorization: `Bearer ${OTHER}` }))).toBe('mcp-connector');
	});

	it('refused without the header or with another header value', () => {
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': INTERNAL })))).toBe(401);
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': INTERNAL, 'x-bims-internal': 'other' })))).toBe(401);
	});

	it('accepted through a proxy: on Vercel the MCP function reaches the agent routes over the network', () => {
		for (const fwd of ['x-forwarded-for', 'x-real-ip', 'x-vercel-id', 'forwarded', 'via']) {
			expect(requireAgentApiKey(req({ ...internal, [fwd]: '203.0.113.9' }))).toBe('mcp-connector');
		}
	});

	it('refused when an Origin header names another host', () => {
		expect(isInternalMcpCall(req({ ...internal, origin: 'https://bims.test' }))).toBe(true);
		expect(isInternalMcpCall(req({ ...internal, origin: 'https://evil.test' }))).toBe(false);
		expect(status(() => requireAgentApiKey(req({ ...internal, origin: 'https://evil.test' })))).toBe(401);
	});

	it('the agent key is not accepted on a call that claims to be internal', () => {
		expect(identifyAgentKey(req({ 'x-api-key': AGENT, 'x-bims-internal': 'mcp' }))).toBeNull();
	});

	it('MCP_API_KEY (the connector key) is never an agent key', () => {
		setEnv({ AGENT_API_KEY: AGENT, MCP_API_KEY: OTHER });
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': OTHER })))).toBe(401);
		expect(status(() => requireAgentApiKey(req({ 'x-api-key': OTHER, 'x-bims-internal': 'mcp' })))).toBe(401);
	});
});
