import { fail } from '@sveltejs/kit';
import { connectDB, MetrologyTool, MetrologyProgram, MetrologyRun, AuditLog, generateId } from '$lib/server/db';
import { requirePermission } from '$lib/server/permissions';
import { laserMm } from '$lib/metrology';
import type { PageServerLoad, Actions } from './$types';

/**
 * Validation -> Metrology: run a saved test program on a metrology tool against one part, with the
 * laser reading taken at each point. Tool setup, calibration and program editing stay on
 * /equipment/metrology/[toolId]; this page is the test bench.
 */
export const load: PageServerLoad = async ({ locals, url }) => {
	requirePermission(locals.user, 'equipment:read');
	await connectDB();
	const tools = (await MetrologyTool.find({ active: true }, { laserLatest: 0 }).sort({ name: 1 }).lean()) as any[];
	const wanted = url.searchParams.get('tool');
	const tool = tools.find((t) => t._id === wanted) ?? tools[0] ?? null;

	let programs: any[] = [];
	let runs: any[] = [];
	if (tool) {
		programs = await MetrologyProgram.find({ toolId: tool._id, archived: false }).sort({ name: 1 }).lean();
		runs = (await MetrologyRun.aggregate([
			{ $match: { toolId: tool._id, kind: { $in: ['program', 'manual'] } } },
			{ $sort: { startedAt: -1 } },
			{ $limit: 40 },
			{
				$project: {
					kind: 1, programName: 1, programRevision: 1, partLabel: 1, status: 1, readingUnit: 1, readingSource: 1,
					startedAt: 1, finishedAt: 1, startedBy: 1, error: 1,
					pointCount: { $size: { $ifNull: ['$points', []] } },
					pathCount: { $size: { $ifNull: ['$path', []] } },
					min: { $min: '$points.value' },
					max: { $max: '$points.value' }
				}
			}
		])) as any[];
	}

	return {
		tools: JSON.parse(JSON.stringify(tools.map((t) => ({ _id: t._id, name: t.name })))),
		tool: JSON.parse(JSON.stringify(tool)),
		programs: JSON.parse(JSON.stringify(programs)),
		runs: JSON.parse(JSON.stringify(runs))
	};
};

const optNum = (data: FormData, key: string): number | null | typeof NaN => {
	const raw = data.get(key)?.toString().trim();
	if (!raw) return null;
	const n = Number(raw);
	return Number.isFinite(n) ? n : NaN;
};

async function audit(locals: App.Locals, toolId: string, oldData: unknown, newData: unknown) {
	await AuditLog.create({
		_id: generateId(),
		action: 'UPDATE',
		tableName: 'metrology_tools',
		recordId: toolId,
		changedBy: locals.user?.username ?? locals.user?._id,
		changedAt: new Date(),
		oldData,
		newData
	});
}

export const actions: Actions = {
	saveLaser: async ({ request, locals }) => {
		requirePermission(locals.user, 'equipment:write');
		await connectDB();
		const data = await request.formData();
		const toolId = data.get('toolId')?.toString() ?? '';
		const tool = (await MetrologyTool.findById(toolId, { laser: 1 }).lean()) as any;
		if (!tool) return fail(404, { error: 'Tool not found' });

		const mmAt4mA = optNum(data, 'mmAt4mA');
		const mmAt20mA = optNum(data, 'mmAt20mA');
		const samples = optNum(data, 'samples') ?? 20;
		if (Number.isNaN(mmAt4mA) || Number.isNaN(mmAt20mA) || Number.isNaN(samples)) return fail(400, { error: 'Laser settings must be numbers' });
		if ((mmAt4mA === null) !== (mmAt20mA === null)) return fail(400, { error: 'Set both distances, or clear both' });
		if (mmAt4mA !== null && mmAt4mA === mmAt20mA) return fail(400, { error: 'The two distances must differ' });
		if (samples < 1 || samples > 500) return fail(400, { error: 'Samples must be 1 to 500' });

		const laser = { mmAt4mA, mmAt20mA, zeroMm: Number(tool.laser?.zeroMm) || 0, samples: Math.round(samples) };
		await MetrologyTool.updateOne({ _id: toolId }, { $set: { laser } });
		await audit(locals, toolId, { laser: tool.laser ?? null }, { laser });
		return { message: 'Laser settings saved' };
	},

	/** Make the laser read 0 where it is now (clear = back to the sensor's own distance). */
	zeroLaser: async ({ request, locals }) => {
		requirePermission(locals.user, 'equipment:write');
		await connectDB();
		const data = await request.formData();
		const toolId = data.get('toolId')?.toString() ?? '';
		const tool = (await MetrologyTool.findById(toolId, { laser: 1, laserLatest: 1 }).lean()) as any;
		if (!tool) return fail(404, { error: 'Tool not found' });

		let zeroMm = 0;
		if (data.get('clear') !== '1') {
			const latest = tool.laserLatest;
			const age = latest?.at ? Date.now() - new Date(latest.at).getTime() : Infinity;
			if (!latest || latest.fault || age > 8000) return fail(409, { error: 'No live laser reading to zero on' });
			const raw = laserMm({ ...tool.laser, zeroMm: 0 }, latest.mA);
			if (raw === null) return fail(400, { error: 'Set the laser distances first' });
			zeroMm = raw;
		}
		await MetrologyTool.updateOne({ _id: toolId }, { $set: { 'laser.zeroMm': zeroMm } });
		await audit(locals, toolId, { zeroMm: tool.laser?.zeroMm ?? 0 }, { zeroMm });
		return { message: zeroMm ? `Laser zeroed at ${zeroMm.toFixed(3)} mm` : 'Laser zero cleared' };
	}
};
