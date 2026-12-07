/**
 * Step runner events upload (STEP-PROGRAM-1 §8, §9.2):
 * POST {deviceId, runId, events: RunnerEvent[] ≤ 200} → {accepted, control}.
 * Each event is stored once (runId + seq) as a Movement Log row and applied
 * once; the answer carries the newest operator control. AGENT_API_KEY.
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { runnerEvents } from '$lib/server/step-program/service';
import { readJsonBody, stepRunnerError } from '$lib/server/step-program/http';
import type { RunnerEvent } from '$lib/step-program/types';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	try {
		const body = await readJsonBody(request);
		const r = await runnerEvents(String(body.deviceId ?? ''), String(body.runId ?? ''), body.events as RunnerEvent[]);
		return json(r);
	} catch (e) {
		return stepRunnerError(e, 'events');
	}
};
