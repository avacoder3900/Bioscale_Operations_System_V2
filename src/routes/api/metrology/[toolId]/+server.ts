import { json, error } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, MetrologyTool, AuditLog, generateId } from '$lib/server/db';
import {
	readBoard,
	sendMetro,
	parseMotion,
	motionCommand,
	startFollower,
	startMaster,
	pushSettings,
	type ToolDevices
} from '$lib/server/metrology';
import { METRO_RETURNS } from '$lib/metrology';
import type { RequestHandler } from './$types';

/**
 * Metrology tool motion (/equipment/metrology/[toolId]).
 *   GET ?board=x|y|both          -> { x?: BoardRead, y?: BoardRead }   (polled by the page)
 *   POST { action: 'motion', op, axis?, um?, x?, y?, direct? } -> { seq, board }
 *   POST { action: 'connect' }   -> { seq, board: 'x' }   Y -> follower, then X -> master of it
 *   POST { action: 'settings' }  -> { ok, problems }      speed + soft travel, once linked
 *   POST { action: 'disconnect' }
 * Positions are real um; $lib/server/metrology converts with the tool's calibration.
 * `direct: true` sends a Y move to the Y board itself (set up as follower, no link needed).
 */

async function loadTool(toolId: string): Promise<ToolDevices & { _id: string; name: string }> {
	await connectDB();
	const tool = (await MetrologyTool.findById(toolId).lean()) as any;
	if (!tool) throw error(404, 'Metrology tool not found');
	return tool;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const returnText = (r: number) => METRO_RETURNS[r] ?? `Board returned ${r}`;

export const GET: RequestHandler = async ({ params, locals, url }) => {
	requirePermission(locals.user, 'equipment:read');
	const tool = await loadTool(params.toolId);
	const which = url.searchParams.get('board') ?? 'x';
	const out: Record<string, unknown> = {};
	const jobs: Promise<void>[] = [];
	if (which === 'x' || which === 'both') {
		jobs.push(readBoard(tool.xDevice?.deviceId, tool.calibration).then((r) => void (out.x = r)));
	}
	if (which === 'y' || which === 'both') {
		jobs.push(readBoard(tool.yDevice?.deviceId, tool.calibration).then((r) => void (out.y = r)));
	}
	await Promise.all(jobs);
	return json(out);
};

export const POST: RequestHandler = async ({ params, locals, request }) => {
	requirePermission(locals.user, 'equipment:write');
	const tool = await loadTool(params.toolId);
	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') throw error(400, 'JSON body required');
	const xId = tool.xDevice?.deviceId;
	const yId = tool.yDevice?.deviceId;
	if (!xId || !yId) return json({ error: 'Set both the X and Y boards first' }, { status: 400 });

	try {
		if (body.action === 'motion') {
			const m = parseMotion(body);
			if (typeof m === 'string') return json({ error: m }, { status: 400 });

			if (m.op === 'stop') {
				// stop both: whichever one is moving acts on it
				await Promise.allSettled([sendMetro(xId, 'stop'), sendMetro(yId, 'stop')]);
				return json({ seq: 0, board: 'x' });
			}

			const direct = body.direct === true && 'axis' in m && m.axis === 'y';
			const board = direct ? 'y' : 'x';
			const deviceId = direct ? yId : xId;
			const known = m.op === 'jog' ? (await readBoard(deviceId, tool.calibration)).status : null;
			const cmd = motionCommand(m, tool.calibration, known);
			if (typeof cmd !== 'string') return json({ error: cmd.error }, { status: 400 });

			const r = await sendMetro(deviceId, cmd);
			if (r < 0) return json({ error: returnText(r) }, { status: 409 });
			return json({ seq: r, board });
		}

		if (body.action === 'connect') {
			const f = await startFollower(tool);
			if (f < 0) return json({ error: `Y board: ${returnText(f)}` }, { status: 409 });
			const r = await startMaster(tool);
			if (r < 0) return json({ error: `X board: ${returnText(r)}` }, { status: 409 });
			await AuditLog.create({
				_id: generateId(),
				action: 'metrology_connect',
				tableName: 'metrology_tools',
				recordId: tool._id,
				changedBy: locals.user?.username ?? locals.user?._id,
				changedAt: new Date(),
				newData: { xDeviceId: xId, yDeviceId: yId }
			});
			return json({ seq: r, board: 'x' });
		}

		if (body.action === 'settings') {
			const problems = await pushSettings(tool);
			return json({ ok: problems.length === 0, problems });
		}

		if (body.action === 'disconnect') {
			await Promise.allSettled([sendMetro(xId, 'role,none'), sendMetro(yId, 'role,none')]);
			return json({ ok: true });
		}
	} catch (e) {
		return json({ error: `Could not reach the board: ${msg(e)}` }, { status: 502 });
	}

	throw error(400, 'Unknown action');
};
