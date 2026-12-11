/**
 * Step runner assignment long-poll (STEP-PROGRAM-1 §8):
 * GET ?deviceId=ot2-<slot>-steprunner&waitMs=≤20000 → 200 RunnerAssignment, or
 * 204 when no run is queued for this device within waitMs. AGENT_API_KEY.
 * The request's abort signal ends the wait (and closes its change stream).
 * On the floor server with its local database, the floor answers first (LOCAL-FIRST-1-C).
 * What the floor cannot answer is relayed to the cloud; the floor never writes Atlas here.
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { runnerAssignment } from '$lib/server/step-program/service';
import { noContent, stepRunnerError } from '$lib/server/step-program/http';
import { floorAssignment } from '$lib/server/floor/route-gate';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	try {
		const deviceId = url.searchParams.get('deviceId') ?? '';
		const waitMs = Number(url.searchParams.get('waitMs') ?? 0);
		const floor = await floorAssignment(deviceId, waitMs, request.signal);
		if (floor) return floor;
		const a = await runnerAssignment(deviceId, waitMs, request.signal);
		return a ? json(a) : noContent();
	} catch (e) {
		return stepRunnerError(e, 'assignment');
	}
};
