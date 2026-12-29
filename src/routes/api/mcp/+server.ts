import { createMcpHandler } from '@modelcontextprotocol/server';
import { buildBimsMcpServer } from '$lib/server/mcp/bims-mcp';
import { requireMcpKey } from '$lib/server/mcp/auth';
import type { RequestHandler } from './$types';

/**
 * Remote MCP endpoint (Streamable HTTP) for BIMS.
 *
 * Deployed with the app on Vercel, so it is publicly reachable over HTTPS —
 * a requirement for Claude custom connectors, which connect from Anthropic's
 * cloud, never from localhost.
 *
 * Stateless: createMcpHandler builds a fresh server (via buildBimsMcpServer)
 * for every request, so this scales across serverless instances with no
 * session affinity. The server is constructed per-request anyway, which lets
 * the tools use event.fetch for zero-round-trip internal calls to /api/agent/*.
 *
 * Auth: requireMcpKey — MCP_API_KEY only (no fallback to the agent key), as a Bearer
 * header or x-api-key header. The ?key= query form is deprecated and stops being read on
 * QUERY_KEY_CUTOFF (PRD 01 R13). The key-in-address route /api/mcp/k/<key> is gone (R12).
 */
const handleMcp: RequestHandler = async (event) => {
	await requireMcpKey(event);
	const handler = createMcpHandler(() => buildBimsMcpServer(event.fetch));
	return handler.fetch(event.request);
};

export const POST = handleMcp;
export const GET = handleMcp;
export const DELETE = handleMcp;

// KBV2: kanban_memo applies a whole memo's changes in one call (one write per step, note and
// status), and the web Memo panel's parser shares this limit; neither fits the 30 s project default.
export const config = { maxDuration: 120 };
