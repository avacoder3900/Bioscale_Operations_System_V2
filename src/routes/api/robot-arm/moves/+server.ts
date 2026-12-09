/**
 * The robot arm Movement Log for agents (2026-11-06).
 *
 *   GET /api/robot-arm/moves?minutes=60&servo=2&device=ot2&group=ot2:liquid&kind=aspirate&limit=500   header x-api-key = agent key
 *     → { moves: [...newest first], total, summary: [{ servo, moves, reversals }],
 *         timing: [{ device, kind, count, totalS, avgS, maxS }] }
 *
 * device: 'arm', 'ot2' (the OT-2's commands) or 'link' (BIMS → OT-2 hops), 2026-11-06; 'gpio' (the arm Pi's
 * pin changes, read from the Pi first, 2026-11-24); 'video' (arm camera streams and Pi heat, read from the
 * Pi first, 2026-12-03); all when left out.
 * group: a type group from $lib/robot-arm/move-types; kind: one exact type.
 * total: how many rows match, past the limit.
 *
 *   GET /api/robot-arm/moves?frames=<row id>   → { frames } — one play's frames (2026-11-06)
 *   GET /api/robot-arm/moves?trace=<row id>    → { trace } — one Arrival row's fast trace (2026-11-11)
 *   GET /api/robot-arm/moves?inplay=<row id>   → { inPlay, goals } — where the arm was during the play (2026-11-11)
 *
 * Same rows and per-servo summary as Maintenance → Movement Log, so "it kept
 * going back and forth in the last hour" can be checked without the page.
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isAgentApiKey } from '$lib/server/api-auth';
import { countArmMoves, getArmMoveFrames, getArmMoveInPlay, getArmMoveTrace, listArmMoves } from '$lib/server/robot-arm-move-log';
import { summarizeServoMoves } from '$lib/robot-arm/move-log';
import { summarizeTiming } from '$lib/robot-arm/ot2-move-log';
import { syncGpioEvents } from '$lib/server/robot-arm-gpio-events';
import { syncVideoEvents } from '$lib/server/robot-arm-video-events';

export const GET: RequestHandler = async ({ request, url }) => {
	if (!isAgentApiKey(request)) return json({ error: 'Unauthorized' }, { status: 401 });
	const framesId = url.searchParams.get('frames');
	if (framesId) return json({ frames: await getArmMoveFrames(framesId.slice(0, 64)) });
	const traceId = url.searchParams.get('trace');
	if (traceId) return json({ trace: await getArmMoveTrace(traceId.slice(0, 64)) });
	const inPlayId = url.searchParams.get('inplay');
	if (inPlayId) return json(await getArmMoveInPlay(inPlayId.slice(0, 64)));
	const minutes = Number(url.searchParams.get('minutes')) || null;
	const servo = Number(url.searchParams.get('servo')) || null;
	const d = url.searchParams.get('device');
	const device: 'arm' | 'ot2' | 'link' | 'gpio' | 'video' | null =
		d === 'arm' || d === 'ot2' || d === 'link' || d === 'gpio' || d === 'video' ? d : null;
	const group = url.searchParams.get('group');
	const kind = url.searchParams.get('kind');
	const limit = Number(url.searchParams.get('limit')) || 500;
	const filter = { sinceMinutes: minutes, servo, device, group, kind };
	const [gpio, video] = await Promise.all([
		device === 'gpio' || (!device && !servo && (!group || group.startsWith('gpio:'))) ? syncGpioEvents({ timeoutMs: 4000 }) : null,
		device === 'video' || (!device && !servo && (!group || group.startsWith('video:'))) ? syncVideoEvents({ timeoutMs: 4000 }) : null
	]);
	const [moves, total] = await Promise.all([listArmMoves({ ...filter, limit }), countArmMoves(filter)]);
	return json({ moves, total, summary: summarizeServoMoves(moves), timing: summarizeTiming(moves), ...(gpio ? { gpio } : {}), ...(video ? { video } : {}) });
};
