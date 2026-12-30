/**
 * Shared answers of the runner routes (/api/agent/step-runner/*). Kept out of
 * the +server.ts files: a route file may export only request handlers.
 */
import { json } from '@sveltejs/kit';
import { StepProgramError, isStepProgramError } from './errors';

/** A StepProgramError becomes {error} with its status; anything else is logged and a 500. */
export function stepRunnerError(e: unknown, route: string): Response {
	if (isStepProgramError(e)) return json({ error: e.message }, { status: e.status });
	// SvelteKit's error() from requireAgentApiKey: let it through as its own status.
	const status = (e as { status?: number })?.status;
	const body = (e as { body?: { message?: string } })?.body;
	if (typeof status === 'number' && status >= 400 && status < 500 && body) return json({ error: body.message ?? 'Request Refused' }, { status });
	console.error(`[step-runner ${route}]`, e instanceof Error ? e.stack ?? e.message : e);
	return json({ error: 'Server Error' }, { status: 500 });
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
	try {
		const b = await request.json();
		if (b && typeof b === 'object' && !Array.isArray(b)) return b as Record<string, unknown>;
	} catch {
		/* fall through */
	}
	throw new StepProgramError(400, 'Invalid JSON Body');
}

export const noContent = () => new Response(null, { status: 204 });
