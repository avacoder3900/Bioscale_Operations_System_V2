import { json, error } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, MetrologyRun, AuditLog, generateId } from '$lib/server/db';
import type { RequestHandler } from './$types';

/**
 * One metrology run.
 *   GET                 -> { run }
 *   GET ?format=csv     -> the points as CSV
 *   POST { action: 'point', label?, x, y, actualX?, actualY?, value?, note? } -> { idx }
 *   POST { action: 'finish', status: 'completed'|'aborted'|'failed', error?, result?, log? }
 * A run that is no longer 'running' takes no more points.
 */

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function csvCell(v: unknown): string {
	const s = v === null || v === undefined ? '' : String(v);
	return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const GET: RequestHandler = async ({ params, locals, url }) => {
	requirePermission(locals.user, 'equipment:read');
	await connectDB();
	const run = (await MetrologyRun.findOne({ _id: params.runId, toolId: params.toolId }).lean()) as any;
	if (!run) throw error(404, 'Run not found');

	if (url.searchParams.get('format') === 'csv') {
		const head = ['idx', 'label', 'x_um', 'y_um', 'actual_x_um', 'actual_y_um', `value_${run.readingUnit || ''}`, 'source', 'laser_mA', 'laser_sd', 'laser_n', 'note', 'at'];
		const rows = (run.points ?? []).map((p: any) =>
			[p.idx, p.label, p.x, p.y, p.actualX, p.actualY, p.value, p.source, p.mA, p.sd, p.n, p.note, new Date(p.at).toISOString()].map(csvCell).join(',')
		);
		const name = `${run.programName || run.kind}-${run.partLabel || run._id}`.replace(/[^A-Za-z0-9._-]+/g, '_');
		return new Response([head.join(','), ...rows].join('\n') + '\n', {
			headers: {
				'Content-Type': 'text/csv; charset=utf-8',
				'Content-Disposition': `attachment; filename="${name}.csv"`
			}
		});
	}
	return json({ run: JSON.parse(JSON.stringify(run)) });
};

export const POST: RequestHandler = async ({ params, locals, request }) => {
	requirePermission(locals.user, 'equipment:write');
	await connectDB();
	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') throw error(400, 'JSON body required');

	if (body.action === 'point') {
		const x = num(body.x);
		const y = num(body.y);
		if (x === null || y === null) return json({ error: 'x and y must be numbers' }, { status: 400 });
		const run = (await MetrologyRun.findOne({ _id: params.runId, toolId: params.toolId }, { status: 1, points: 1 }).lean()) as any;
		if (!run) throw error(404, 'Run not found');
		if (run.status !== 'running') return json({ error: 'Run is closed' }, { status: 409 });
		const idx = (run.points ?? []).length;
		const point = {
			idx,
			label: text(body.label) || `P${idx + 1}`,
			x,
			y,
			actualX: num(body.actualX),
			actualY: num(body.actualY),
			value: num(body.value),
			source: body.source === 'laser' || body.source === 'none' ? body.source : 'typed',
			mA: num(body.mA),
			sd: num(body.sd),
			n: num(body.n),
			note: text(body.note, 500),
			at: new Date()
		};
		// status in the filter: a run closed between the read and this write takes nothing
		const r = await MetrologyRun.updateOne({ _id: params.runId, status: 'running' }, { $push: { points: point } });
		if (r.modifiedCount !== 1) return json({ error: 'Run is closed' }, { status: 409 });
		return json({ idx });
	}

	if (body.action === 'finish') {
		const status = body.status;
		if (status !== 'completed' && status !== 'aborted' && status !== 'failed') {
			return json({ error: 'status must be completed, aborted or failed' }, { status: 400 });
		}
		const set: Record<string, unknown> = { status, finishedAt: new Date(), error: text(body.error, 500) };
		if (body.result !== undefined) set.result = body.result;
		if (Array.isArray(body.log)) {
			set.log = body.log.slice(-500).map((l: any) => ({
				at: new Date(typeof l?.at === 'string' || typeof l?.at === 'number' ? l.at : Date.now()),
				level: l?.level === 'error' || l?.level === 'warn' ? l.level : 'info',
				msg: text(l?.msg, 300)
			}));
		}
		const r = await MetrologyRun.updateOne({ _id: params.runId, toolId: params.toolId, status: 'running' }, { $set: set });
		if (r.matchedCount !== 1) return json({ error: 'Run not found or already closed' }, { status: 409 });
		await AuditLog.create({
			_id: generateId(),
			action: 'UPDATE',
			tableName: 'metrology_runs',
			recordId: params.runId,
			changedBy: locals.user?.username ?? locals.user?._id,
			changedAt: new Date(),
			newData: { status, error: set.error }
		});
		return json({ ok: true });
	}

	throw error(400, 'Unknown action');
};
