/**
 * Shared bits of the Teach ▸ Step Programs routes (STEP-PROGRAM-1 §10): the
 * acting user, the error mapping, and the "service not built yet" check (the
 * service stubs throw StepProgramError(501) until the server side lands; the
 * pages then render empty instead of failing).
 */
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db/connection';
import { StepProgramError } from '$lib/server/step-program/service';

export const NOT_AVAILABLE = 'Step Programs Not Available';

export const isNotImplemented = (err: unknown) => err instanceof StepProgramError && err.status === 501;

export function spFail(err: unknown) {
	if (err instanceof StepProgramError) return fail(err.status === 501 ? 503 : err.status, { error: err.status === 501 ? NOT_AVAILABLE : err.message });
	console.error('[step-program]', err);
	return fail(500, { error: err instanceof Error ? err.message : 'Unexpected error.' });
}

/** manufacturing:write for every Step Program edit; returns the form and the acting user. */
export async function spWriter({ request, locals }: { request: Request; locals: App.Locals }) {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:write');
	await connectDB();
	const d = await request.formData();
	return { d, field: (k: string) => d.get(k)?.toString() ?? null, user: { _id: locals.user._id, username: locals.user.username } };
}

export const toJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
