/**
 * Step runner events upload (STEP-PROGRAM-1 §8, §9.2):
 * POST {deviceId, runId, events: RunnerEvent[] ≤ 200} → {accepted, control}.
 * Each event is stored once (runId + seq) as a Movement Log row and applied
 * once; the answer carries the newest operator control. AGENT_API_KEY.
 * On the floor server with its local database, the batch goes into the floor's
 * outbox and is forwarded here in order (LOCAL-FIRST-1-C).
 * What the floor cannot answer is relayed to the cloud; the floor never writes Atlas here.
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { runnerEvents } from '$lib/server/step-program/service';
import { readJsonBody, stepRunnerError } from '$lib/server/step-program/http';
import { floorEvents } from '$lib/server/floor/route-gate';
import type { RunnerEvent } from '$lib/step-program/types';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	try {
		const body = await readJsonBody(request);
		const floor = await floorEvents(String(body.deviceId ?? ''), String(body.runId ?? ''), body.events, body);
		if (floor) return floor;
		const r = await runnerEvents(String(body.deviceId ?? ''), String(body.runId ?? ''), body.events as RunnerEvent[]);
		return json(r);
	} catch (e) {
		return stepRunnerError(e, 'events');
	}
};
