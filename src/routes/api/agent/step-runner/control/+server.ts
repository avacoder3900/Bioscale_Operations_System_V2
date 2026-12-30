/**
 * Step runner control long-poll (STEP-PROGRAM-1 §7.3, §8):
 * GET ?deviceId=&runId=&after=<seq>&waitMs=≤20000 → 200 {seq, action} for the
 * newest pause / resume / stop after `after`, or 204. AGENT_API_KEY.
 * The request's abort signal ends the wait (and closes its change stream).
 * On the floor server with its local database, the floor answers first (LOCAL-FIRST-1-C).
 * What the floor cannot answer is relayed to the cloud; the floor never writes Atlas here.
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { runnerControl } from '$lib/server/step-program/service';
import { noContent, stepRunnerError } from '$lib/server/step-program/http';
import { floorControl } from '$lib/server/floor/route-gate';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	try {
		const deviceId = url.searchParams.get('deviceId') ?? '';
		const runId = url.searchParams.get('runId') ?? '';
		const after = Number(url.searchParams.get('after') ?? 0);
		const waitMs = Number(url.searchParams.get('waitMs') ?? 0);
		const floor = await floorControl(deviceId, runId, after, waitMs, request.signal);
		if (floor) return floor;
		const c = await runnerControl(deviceId, runId, after, waitMs, request.signal);
		return c ? json(c) : noContent();
	} catch (e) {
		return stepRunnerError(e, 'control');
	}
};
