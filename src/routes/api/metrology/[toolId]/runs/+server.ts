import { json, error } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, MetrologyTool, MetrologyProgram, MetrologyRun, AuditLog, generateId } from '$lib/server/db';
import { expandProgram, MAX_PATH_POINTS } from '$lib/metrology';
import type { RequestHandler } from './$types';

/**
 * Start a metrology run.
 *   POST { kind: 'program', programId, partLabel?, notes? } -> { run }  path snapshotted now
 *   POST { kind: 'manual' | 'calibration', partLabel?, notes?, surface? } -> { run }
 */
export const POST: RequestHandler = async ({ params, locals, request }) => {
	requirePermission(locals.user, 'equipment:write');
	await connectDB();
	const tool = (await MetrologyTool.findById(params.toolId).lean()) as any;
	if (!tool) throw error(404, 'Metrology tool not found');
	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') throw error(400, 'JSON body required');

	const kind = body.kind;
	if (kind !== 'program' && kind !== 'manual' && kind !== 'calibration') {
		return json({ error: 'kind must be program, manual or calibration' }, { status: 400 });
	}
	const text = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

	const run: Record<string, unknown> = {
		_id: generateId(),
		toolId: tool._id,
		kind,
		partLabel: text(body.partLabel),
		notes: text(body.notes, 2000),
		surface: text(body.surface),
		readingSource: body.readingSource === 'laser' || body.readingSource === 'none' ? body.readingSource : 'typed',
		calibrationSnapshot: tool.calibration ?? null,
		startedAt: new Date(),
		startedBy: { _id: locals.user!._id, username: locals.user!.username }
	};

	if (kind === 'program') {
		const program = (await MetrologyProgram.findOne({ _id: body.programId, toolId: tool._id }).lean()) as any;
		if (!program) return json({ error: 'Program not found' }, { status: 404 });
		const path = expandProgram(program);
		if (path.length === 0) return json({ error: 'Program has no points' }, { status: 400 });
		if (path.length > MAX_PATH_POINTS) return json({ error: `Program has more than ${MAX_PATH_POINTS} points` }, { status: 400 });
		Object.assign(run, {
			programId: program._id,
			programName: program.name,
			programRevision: program.revision,
			surface: program.surface,
			readingUnit: run.readingSource === 'laser' ? (tool.laser?.mmAt4mA != null && tool.laser?.mmAt20mA != null ? 'mm' : 'mA') : program.readingUnit,
			path
		});
	}

	if (kind !== 'program' && run.readingSource === 'laser') {
		run.readingUnit = tool.laser?.mmAt4mA != null && tool.laser?.mmAt20mA != null ? 'mm' : 'mA';
	}
	const created = await MetrologyRun.create(run);
	await AuditLog.create({
		_id: generateId(),
		action: 'INSERT',
		tableName: 'metrology_runs',
		recordId: created._id,
		changedBy: locals.user?.username ?? locals.user?._id,
		changedAt: new Date(),
		newData: { toolId: tool._id, kind, programId: run.programId ?? null, partLabel: run.partLabel }
	});
	return json({ run: JSON.parse(JSON.stringify(created.toObject())) });
};
