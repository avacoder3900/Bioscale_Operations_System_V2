/** Shared answers for the /api/auth routes. */
import { json } from '@sveltejs/kit';
import { StepUpError, stepUpErrorResponse } from '../step-up';
import { PasskeyError } from './service';

/** Turns a StepUpError or PasskeyError into its JSON answer; anything else is rethrown. */
export function authErrorResponse(e: unknown): Response {
	if (e instanceof StepUpError) return stepUpErrorResponse(e);
	if (e instanceof PasskeyError) return json({ error: e.message, code: e.code }, { status: e.status });
	throw e;
}

export const unauthorized = () => json({ error: 'Unauthorized', code: 'UNAUTHORIZED' }, { status: 401 });

/** A small JSON object body, or null. */
export async function readJsonBody(request: Request, max = 64_000): Promise<Record<string, any> | null> {
	try {
		const text = await request.text();
		if (text.length > max) return null;
		const b = JSON.parse(text);
		return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
	} catch {
		return null;
	}
}
