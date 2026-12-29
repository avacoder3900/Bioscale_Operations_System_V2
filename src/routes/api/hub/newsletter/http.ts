/** Shared by the newsletter routes: the admin-and-signed-in gate and error answers. */
import { json } from '@sveltejs/kit';
import { isAdmin } from '$lib/server/permissions';
import { requireHuman, type HumanGateEvent } from '$lib/server/machine-actor';
import { NewsletterError, STATUS_FOR, type Actor } from '$lib/server/newsletter/service';

export const fail = (status: number, message: string) => json({ message, error: message }, { status });

/** A signed-in admin, or the Response to return. Keys and machine callers are refused. */
export async function adminActor(event: HumanGateEvent, actionId: string): Promise<{ actor: Actor } | { response: Response }> {
	const gate = await requireHuman(event, actionId);
	if (!gate.ok) return { response: gate.response };
	if (!isAdmin(gate.user as any)) return { response: fail(403, 'Admins only') };
	return { actor: { _id: String(gate.user._id), username: gate.user.username } };
}

export function errorResponse(e: unknown): Response {
	if (e instanceof NewsletterError) return fail(STATUS_FOR[e.code], e.message);
	throw e;
}
