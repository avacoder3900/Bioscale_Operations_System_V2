import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { requireHuman } from '$lib/server/machine-actor';
import { forwardToResearch, researchPathAllowed } from '$lib/server/research-proxy';
import type { RequestHandler } from './$types';

/**
 * /api/agent/research/<path> — transparent proxy to brevitest-research-v2's
 * /api/agent/<path> for the analysis + calibration surface, so the BIMS MCP
 * connector can drive research analysis with the same key/actor conventions.
 *
 * Allowlisted prefixes only (analysis/, calibration/). The research app enforces
 * its own validation and records `agent:<actor>` on writes; BIMS's machineWrite
 * records the machine_activity row. Responses are passed through verbatim.
 */
/** Research-app approvals a key caller may never make (PRD 01, HUMAN_ONLY_ACTIONS). */
function humanOnlyResearchAction(method: string, path: string): string | null {
	if (method !== 'POST') return null;
	if (/^calibration\/curves\/[^/]+\/activate\/?$/.test(path)) return 'research_calibration_activate_curve';
	if (/^calibration\/fill-lots\/[^/]+\/assign-curve-set\/?$/.test(path)) return 'research_fill_lot_assign_curve_set';
	return null;
}

const proxy: RequestHandler = async ({ request, params, url, locals }) => {
	const path = params.path ?? '';
	// These two are decided by a person in the research app. A key caller is refused here
	// (403 HUMAN_ONLY + MACHINE_REFUSED audit row); nothing is forwarded for anyone.
	const humanOnly = humanOnlyResearchAction(request.method, path);
	if (humanOnly === 'research_calibration_activate_curve') {
		const gate = await requireHuman({ request, locals }, 'research_calibration_activate_curve');
		if (!gate.ok) return gate.response;
		return json({ success: false, error: 'Approve the curve in the research app, not through this route.' }, { status: 405 });
	}
	if (humanOnly === 'research_fill_lot_assign_curve_set') {
		const gate = await requireHuman({ request, locals }, 'research_fill_lot_assign_curve_set');
		if (!gate.ok) return gate.response;
		return json({ success: false, error: 'Assign the curve set in the research app, not through this route.' }, { status: 405 });
	}
	requireAgentApiKey(request);
	if (!researchPathAllowed(path)) {
		return json({ success: false, error: `Path not proxied: ${path}` }, { status: 404 });
	}
	const method = request.method === 'POST' ? 'POST' : 'GET';
	const body = method === 'POST' ? await request.text() : undefined;
	const result = await forwardToResearch(path, { method, query: url.searchParams, body });
	return new Response(result.body, { status: result.status, headers: { 'content-type': 'application/json' } });
};

export const GET = proxy;
export const POST = proxy;
