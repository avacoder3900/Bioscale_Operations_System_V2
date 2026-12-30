/**
 * The browser's half of the arm camera video log (2026-12-03): who opened the
 * video, on which page, over which route, what it drew, and when it fell back
 * to JPEG frames. One robot_arm_moves row (device 'video') per event; see
 * $lib/robot-arm/video-events. A Viewer End also reads the Pi's own rows in,
 * so the encoder's side of the same stream lands next to it.
 *
 * POST { event: 'view_start' | 'view_end' | 'view_fallback', view, client, ... }
 * Sent with fetch(keepalive) or navigator.sendBeacon (page closing), so it
 * answers 204 and never blocks the page.
 */
import { error } from '@sveltejs/kit';
import { connectDB, generateId } from '$lib/server/db';
import { writeArmMoveRow } from '$lib/server/robot-arm-move-log';
import { setStamp } from '$lib/server/robot-arm-set';
import { requirePermission } from '$lib/server/permissions';
import { syncVideoEvents } from '$lib/server/robot-arm-video-events';
import { parseViewEvent, viewRow } from '$lib/robot-arm/video-events';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:read');

	let raw: unknown;
	try {
		raw = JSON.parse(await request.text());
	} catch {
		error(400, 'Body must be JSON');
	}
	const body = parseViewEvent(raw);
	if (!body) error(400, 'Not a video log event');

	await connectDB();
	const row = viewRow(body, {
		_id: generateId(),
		at: new Date(),
		user: { _id: locals.user._id, username: locals.user.username }
	});
	await writeArmMoveRow({ ...row, ...(await setStamp()) });
	if (body.event === 'view_end' || body.event === 'view_fallback') {
		// The Pi writes its Stream End when the connection closes; give it a moment.
		// Awaited, not a timer: a serverless function may be frozen once it answers.
		// Nobody waits on this answer (keepalive fetch / sendBeacon).
		await new Promise((r) => setTimeout(r, 1500));
		await syncVideoEvents({ force: true, timeoutMs: 4000 });
	}
	return new Response(null, { status: 204 });
};
