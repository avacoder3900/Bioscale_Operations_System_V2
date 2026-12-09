import { json, error } from '@sveltejs/kit';
import { hasPermission } from '$lib/server/permissions';
import { resolveCode, rogCtx } from '$lib/server/services/rog';
import type { RequestHandler } from './$types';

/** Scan any code, get the record it belongs to: a PO, a lot, a part or a session. */
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	if (!hasPermission(locals.user as any, 'inventory:read')) throw error(403, 'Permission denied: requires inventory:read');

	const code = url.searchParams.get('code') ?? '';
	const hit = await resolveCode(rogCtx(url.searchParams.get('test') === '1'), code);
	if (!hit) return json({ found: false, error: `Nothing in BIMS has barcode "${code.trim()}"` }, { status: 404 });
	return json({ found: true, ...hit });
};
