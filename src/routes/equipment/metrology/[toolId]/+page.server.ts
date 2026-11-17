import { error, fail } from '@sveltejs/kit';
import { connectDB, MetrologyTool, MetrologyProgram, MetrologyRun, AuditLog, generateId } from '$lib/server/db';
import { requirePermission } from '$lib/server/permissions';
import { expandProgram, MAX_PATH_POINTS, type PathPoint } from '$lib/metrology';
import type { PageServerLoad, Actions } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	requirePermission(locals.user, 'equipment:read');
	await connectDB();
	const tool = await MetrologyTool.findById(params.toolId).lean();
	if (!tool) throw error(404, 'Metrology tool not found');

	const programs = await MetrologyProgram.find({ toolId: params.toolId, archived: false }).sort({ name: 1 }).lean();
	const runs = (await MetrologyRun.find({ toolId: params.toolId }, { path: 0, calibrationSnapshot: 0 })
		.sort({ startedAt: -1 })
		.limit(100)
		.lean()) as any[];

	return {
		tool: JSON.parse(JSON.stringify(tool)),
		programs: JSON.parse(JSON.stringify(programs)),
		runs: JSON.parse(
			JSON.stringify(
				runs.map((r) => ({
					...r,
					pointCount: r.points?.length ?? 0,
					// manual runs are the source for "Save As Program", so they keep their points
					points: r.kind === 'manual' ? r.points : undefined
				}))
			)
		)
	};
};

const actor = (locals: App.Locals) => ({ _id: locals.user!._id, username: locals.user!.username });

async function audit(locals: App.Locals, action: string, table: string, id: string, oldData: unknown, newData: unknown) {
	await AuditLog.create({
		_id: generateId(),
		action,
		tableName: table,
		recordId: id,
		changedBy: locals.user?.username ?? locals.user?._id,
		changedAt: new Date(),
		oldData,
		newData
	});
}

function numField(data: FormData, key: string, { min, max }: { min: number; max: number }): number | null {
	const raw = data.get(key)?.toString().trim();
	if (!raw) return null;
	const n = Number(raw);
	return Number.isFinite(n) && n >= min && n <= max ? n : NaN;
}

/** "label, x, y" or "x, y" per line, um. */
function parsePoints(text: string): PathPoint[] | string {
	const out: PathPoint[] = [];
	const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
	for (const [i, line] of lines.entries()) {
		const parts = line.split(/[,\t;]/).map((p) => p.trim());
		const nums = parts.slice(-2).map(Number);
		if (parts.length < 2 || nums.some((n) => !Number.isFinite(n))) return `Line ${i + 1}: expected "label, x, y" or "x, y"`;
		out.push({ label: parts.length > 2 ? parts.slice(0, -2).join(' ') : `P${i + 1}`, x: nums[0], y: nums[1] });
	}
	return out;
}

export const actions: Actions = {
	saveCalibration: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'equipment:write');
		await connectDB();
		const tool = (await MetrologyTool.findById(params.toolId).lean()) as any;
		if (!tool) return fail(404, { error: 'Tool not found' });
		const data = await request.formData();

		const fields = {
			'calibration.x.travelMaxUm': numField(data, 'xTravelMaxUm', { min: 50, max: 200000 }),
			'calibration.y.travelMaxUm': numField(data, 'yTravelMaxUm', { min: 50, max: 200000 }),
			'calibration.x.scale': numField(data, 'xScale', { min: 0.5, max: 2 }),
			'calibration.y.scale': numField(data, 'yScale', { min: 0.5, max: 2 }),
			'calibration.stepDelayUs': numField(data, 'stepDelayUs', { min: 200, max: 20000 }),
			'calibration.settleMs': numField(data, 'settleMs', { min: 0, max: 60000 })
		};
		const set: Record<string, number> = {};
		for (const [k, v] of Object.entries(fields)) {
			if (v === null) continue;
			if (Number.isNaN(v)) return fail(400, { error: `${k.split('.').pop()} is out of range` });
			set[k] = v;
		}
		if (Object.keys(set).length === 0) return fail(400, { error: 'Nothing to save' });
		for (const axis of ['x', 'y'] as const) {
			if (set[`calibration.${axis}.scale`] !== undefined && set[`calibration.${axis}.scale`] !== tool.calibration?.[axis]?.scale) {
				(set as any)[`calibration.${axis}.scaleCalibratedAt`] = new Date();
				(set as any)[`calibration.${axis}.scaleNote`] = 'entered by hand';
			}
		}
		await MetrologyTool.updateOne({ _id: params.toolId }, { $set: set });
		await audit(locals, 'UPDATE', 'metrology_tools', params.toolId, { calibration: tool.calibration }, set);
		return { success: true, message: 'Calibration saved' };
	},

	saveScale: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'equipment:write');
		await connectDB();
		const data = await request.formData();
		const axis = data.get('axis')?.toString();
		const scale = Number(data.get('scale'));
		const note = data.get('note')?.toString().slice(0, 300) ?? '';
		if (axis !== 'x' && axis !== 'y') return fail(400, { error: 'Axis must be x or y' });
		if (!Number.isFinite(scale) || scale < 0.5 || scale > 2) return fail(400, { error: 'Scale must be between 0.5 and 2' });
		const tool = (await MetrologyTool.findById(params.toolId).lean()) as any;
		if (!tool) return fail(404, { error: 'Tool not found' });
		const set = {
			[`calibration.${axis}.scale`]: scale,
			[`calibration.${axis}.scaleCalibratedAt`]: new Date(),
			[`calibration.${axis}.scaleNote`]: note
		};
		await MetrologyTool.updateOne({ _id: params.toolId }, { $set: set });
		await audit(locals, 'UPDATE', 'metrology_tools', params.toolId, { [`${axis}.scale`]: tool.calibration?.[axis]?.scale }, set);
		return { success: true, message: `${axis.toUpperCase()} scale saved: ${scale.toFixed(5)}` };
	},

	saveProgram: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'equipment:write');
		await connectDB();
		const data = await request.formData();
		const id = data.get('programId')?.toString() || null;
		const name = data.get('name')?.toString().trim();
		const kind = data.get('kind')?.toString();
		if (!name) return fail(400, { error: 'Program name is required' });
		if (kind !== 'grid' && kind !== 'points') return fail(400, { error: 'Pick Grid or Point List' });

		const doc: Record<string, unknown> = {
			name,
			surface: data.get('surface')?.toString().trim().slice(0, 200) ?? '',
			description: data.get('description')?.toString().trim().slice(0, 2000) ?? '',
			kind,
			readingMode: data.get('readingMode') === 'dwell' ? 'dwell' : 'prompt',
			readingUnit: data.get('readingUnit')?.toString().trim().slice(0, 20) || 'um',
			updatedBy: actor(locals)
		};
		const settle = data.get('settleMs')?.toString().trim();
		doc.settleMs = settle ? Math.max(0, Math.min(60000, Number(settle) || 0)) : null;

		if (kind === 'grid') {
			const g: Record<string, number> = {};
			for (const k of ['x0', 'x1', 'dx', 'y0', 'y1', 'dy']) {
				const n = Number(data.get(k));
				if (!Number.isFinite(n)) return fail(400, { error: `Grid ${k} must be a number` });
				g[k] = n;
			}
			if (g.dx <= 0 || g.dy <= 0 || g.x1 < g.x0 || g.y1 < g.y0) return fail(400, { error: 'Grid needs start ≤ end and steps > 0' });
			doc.grid = g;
			doc.points = [];
		} else {
			const pts = parsePoints(data.get('points')?.toString() ?? '');
			if (typeof pts === 'string') return fail(400, { error: pts });
			doc.points = pts;
		}
		const count = expandProgram(doc as any).length;
		if (count === 0) return fail(400, { error: 'Program has no points' });
		if (count > MAX_PATH_POINTS) return fail(400, { error: `More than ${MAX_PATH_POINTS} points` });

		if (id) {
			const old = (await MetrologyProgram.findOne({ _id: id, toolId: params.toolId }).lean()) as any;
			if (!old) return fail(404, { error: 'Program not found' });
			await MetrologyProgram.updateOne({ _id: id }, { $set: doc, $inc: { revision: 1 } });
			await audit(locals, 'UPDATE', 'metrology_programs', id, { revision: old.revision, grid: old.grid, points: old.points?.length }, doc);
			return { success: true, message: `${name} saved (${count} points)` };
		}
		const created = await MetrologyProgram.create({ _id: generateId(), toolId: params.toolId, ...doc, createdBy: actor(locals) });
		await audit(locals, 'INSERT', 'metrology_programs', created._id, null, { name, kind, points: count });
		return { success: true, message: `${name} created (${count} points)`, programId: created._id };
	},

	archiveProgram: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'equipment:write');
		await connectDB();
		const id = (await request.formData()).get('programId')?.toString();
		const r = await MetrologyProgram.updateOne({ _id: id, toolId: params.toolId }, { $set: { archived: true, updatedBy: actor(locals) } });
		if (r.matchedCount !== 1) return fail(404, { error: 'Program not found' });
		await audit(locals, 'UPDATE', 'metrology_programs', id!, { archived: false }, { archived: true });
		return { success: true, message: 'Program archived' };
	},

	programFromRun: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'equipment:write');
		await connectDB();
		const data = await request.formData();
		const runId = data.get('runId')?.toString();
		const name = data.get('name')?.toString().trim();
		if (!name) return fail(400, { error: 'Program name is required' });
		const run = (await MetrologyRun.findOne({ _id: runId, toolId: params.toolId }).lean()) as any;
		if (!run) return fail(404, { error: 'Run not found' });
		const points = (run.points ?? []).map((p: any) => ({ label: p.label, x: p.x, y: p.y }));
		if (points.length === 0) return fail(400, { error: 'That run has no recorded points' });
		const created = await MetrologyProgram.create({
			_id: generateId(),
			toolId: params.toolId,
			name,
			surface: data.get('surface')?.toString().trim() || run.surface || '',
			description: `Recorded by jogging in run ${run._id}`,
			kind: 'points',
			points,
			readingUnit: run.readingUnit || 'um',
			createdBy: actor(locals),
			updatedBy: actor(locals)
		});
		await audit(locals, 'INSERT', 'metrology_programs', created._id, null, { name, fromRun: run._id, points: points.length });
		return { success: true, message: `${name} created from ${points.length} recorded points`, programId: created._id };
	}
};
