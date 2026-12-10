/**
 * Movement Log device reads (2026-12-10).
 *
 *   POST → { ot2, gpio, video, wrote }
 *
 * The page calls this after it shows the log; when wrote is true it reads
 * the log again ($lib/server/move-log-sync).
 */
import { error, json } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { syncMoveLogDevices } from '$lib/server/move-log-sync';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals }) => {
	if (!locals.user) error(401, 'Unauthorized');
	requirePermission(locals.user, 'manufacturing:read');
	try {
		return json(await syncMoveLogDevices());
	} catch (err) {
		error(500, err instanceof Error ? err.message : String(err));
	}
};
