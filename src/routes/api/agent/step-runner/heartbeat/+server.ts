/**
 * Step runner heartbeat (STEP-PROGRAM-1 §7.1): POST every ~10 s
 * {deviceId, version, robot: {api_version, system_version, robot_serial, name},
 * armLink: {up, rttMs, clockOffsetMs}, state, runId} → {ok, serverTime}.
 * AGENT_API_KEY.
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { runnerHeartbeat } from '$lib/server/step-program/service';
import { readJsonBody, stepRunnerError } from '$lib/server/step-program/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	try {
		const body = await readJsonBody(request);
		return json(await runnerHeartbeat(String(body.deviceId ?? ''), body));
	} catch (e) {
		return stepRunnerError(e, 'heartbeat');
	}
};
