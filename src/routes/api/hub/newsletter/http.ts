/**
 * Shared by the newsletter routes: the admin check and error answers. Each route
 * calls requireHuman itself with its own action id (the registry test in
 * machine-actor.test.ts looks for that call) and hands the result here.
 */
import { json } from '@sveltejs/kit';
import { isAdmin } from '$lib/server/permissions';
import type { HumanGate } from '$lib/server/machine-actor';
import { NewsletterError, STATUS_FOR, type Actor } from '$lib/server/newsletter/service';

export const fail = (status: number, message: string) => json({ message, error: message }, { status });

/** A signed-in admin, or the Response to return. Keys and machine callers were refused by requireHuman. */
export function adminActor(gate: HumanGate<{ _id: string; username: string }>): { actor: Actor } | { response: Response } {
	if (!gate.ok) return { response: gate.response };
	if (!isAdmin(gate.user as any)) return { response: fail(403, 'Admins only') };
	return { actor: { _id: String(gate.user._id), username: gate.user.username } };
}

export function errorResponse(e: unknown): Response {
	if (e instanceof NewsletterError) return fail(STATUS_FOR[e.code], e.message);
	throw e;
}
