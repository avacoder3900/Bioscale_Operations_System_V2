/**
 * Step runner cart check (STEP-PROGRAM-1 §8): POST {deviceId, runId, cart,
 * barcode} → {decision: 'fill' | 'skip', reason}. The Protocol mode's scan
 * rules (cartScanProblem); a fill puts the cart on the run's wax run.
 * AGENT_API_KEY. On the floor server with its local database, the floor answers
 * first (LOCAL-FIRST-1-C).
 * What the floor cannot answer is relayed to the cloud; the floor never writes Atlas here.
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { runnerCheckCart } from '$lib/server/step-program/service';
import { readJsonBody, stepRunnerError } from '$lib/server/step-program/http';
import { floorCheckCart } from '$lib/server/floor/route-gate';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	try {
		const body = await readJsonBody(request);
		const barcode = typeof body.barcode === 'string' ? body.barcode : '';
		const floor = await floorCheckCart(String(body.deviceId ?? ''), String(body.runId ?? ''), Number(body.cart), barcode, body);
		if (floor) return floor;
		return json(await runnerCheckCart(String(body.deviceId ?? ''), String(body.runId ?? ''), Number(body.cart), barcode));
	} catch (e) {
		return stepRunnerError(e, 'check-cart');
	}
};
