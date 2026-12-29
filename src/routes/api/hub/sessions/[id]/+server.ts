/** GET /api/hub/sessions/[id] → { session } including the frozen `startPackage`. */
import { json } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { getSession } from '$lib/server/hub/sessions';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params }) => {
	if (!locals.user) return json({ message: 'Unauthorized', error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'kanban:read');
	const session = await getSession(params.id);
	if (!session) return json({ message: 'Session not found.', error: 'Session not found.' }, { status: 404 });
	return json({ session });
};
