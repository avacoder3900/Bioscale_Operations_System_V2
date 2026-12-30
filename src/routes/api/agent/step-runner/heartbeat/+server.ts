/**
 * Step runner heartbeat (STEP-PROGRAM-1 §7.1): POST every ~10 s
 * {deviceId, version, robot: {api_version, system_version, robot_serial, name},
 * armLink: {up, rttMs, clockOffsetMs}, state, runId} → {ok, serverTime}.
 * AGENT_API_KEY. On the floor server with its local database, the floor answers
 * first (LOCAL-FIRST-1-C).
 * What the floor cannot answer is relayed to the cloud; the floor never writes Atlas here.
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { runnerHeartbeat } from '$lib/server/step-program/service';
import { readJsonBody, stepRunnerError } from '$lib/server/step-program/http';
import { floorHeartbeat } from '$lib/server/floor/route-gate';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	try {
		const body = await readJsonBody(request);
		const floor = await floorHeartbeat(String(body.deviceId ?? ''), body);
		if (floor) return floor;
		return json(await runnerHeartbeat(String(body.deviceId ?? ''), body));
	} catch (e) {
		return stepRunnerError(e, 'heartbeat');
	}
};
