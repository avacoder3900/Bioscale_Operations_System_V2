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
 * Several at once (2026-12-10): devices=arm,ot2  groups=ot2:liquid,arm:servo  servos=1,2  (an empty one = none,
 * left out = all); these win over device / group / servo.
 * total: how many rows match, past the limit.
 * set: one Robot Arm Set's rows (its _id or its number, 2026-12-10): its own, plus for Set 1 the older rows
 * without a setId (ROBOT-ARM-SETS-DESIGN "Rows Written Before Step 4"); its Pi is the one read for gpio and video.
 * Left out = every row and the default Set's Pi, as before. An unknown Set is a 404.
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
import { deviceOn, groupOn, MOVE_GROUPS, parseMoveSelection, type MoveDevice } from '$lib/robot-arm/move-types';
import { getRobotArmSet, type RobotArmSetLike } from '$lib/server/robot-arm-set';

export const GET: RequestHandler = async ({ request, url }) => {
	if (!isAgentApiKey(request)) return json({ error: 'Unauthorized' }, { status: 401 });
	const framesId = url.searchParams.get('frames');
	if (framesId) return json({ frames: await getArmMoveFrames(framesId.slice(0, 64)) });
	const traceId = url.searchParams.get('trace');
	if (traceId) return json({ trace: await getArmMoveTrace(traceId.slice(0, 64)) });
	const inPlayId = url.searchParams.get('inplay');
	if (inPlayId) return json(await getArmMoveInPlay(inPlayId.slice(0, 64)));
	const minutes = Number(url.searchParams.get('minutes')) || null;
	const selection = parseMoveSelection(url.searchParams);
	const kind = url.searchParams.get('kind');
	const limit = Number(url.searchParams.get('limit')) || 500;
	const setParam = url.searchParams.get('set')?.trim().slice(0, 64) || null;
	let set: RobotArmSetLike | undefined;
	if (setParam) {
		const found = /^\d+$/.test(setParam) ? await getRobotArmSet({ number: Number(setParam) }) : await getRobotArmSet({ setId: setParam });
		if (!found) return json({ error: `No Robot Arm Set ${setParam}` }, { status: 404 });
		set = found;
	}
	const filter = { sinceMinutes: minutes, selection, kind, set };
	// The Pi's pin changes and video log are read in first when any of their rows can show.
	const wanted = (d: MoveDevice) => deviceOn(selection, d) && MOVE_GROUPS.some((g) => g.device === d && groupOn(selection, g.id));
	const [gpio, video] = await Promise.all([
		wanted('gpio') ? syncGpioEvents({ timeoutMs: 4000, set }) : null,
		wanted('video') ? syncVideoEvents({ timeoutMs: 4000, set }) : null
	]);
	const [moves, total] = await Promise.all([listArmMoves({ ...filter, limit }), countArmMoves(filter)]);
	return json({ moves, total, summary: summarizeServoMoves(moves), timing: summarizeTiming(moves), ...(gpio ? { gpio } : {}), ...(video ? { video } : {}) });
};
