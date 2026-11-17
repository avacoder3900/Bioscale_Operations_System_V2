import { fail, redirect } from '@sveltejs/kit';
import { connectDB, MetrologyTool, MetrologyRun, Spu, AuditLog, generateId } from '$lib/server/db';
import { requirePermission } from '$lib/server/permissions';
import type { PageServerLoad, Actions } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'equipment:read');
	await connectDB();

	const tools = (await MetrologyTool.find({ active: true }).sort({ name: 1 }).lean()) as any[];
	const lastRuns = (await MetrologyRun.aggregate([
		{ $match: { toolId: { $in: tools.map((t) => t._id) } } },
		{ $sort: { startedAt: -1 } },
		{ $group: { _id: '$toolId', at: { $first: '$startedAt' }, count: { $sum: 1 } } }
	])) as { _id: string; at: Date; count: number }[];
	const runsByTool = new Map(lastRuns.map((r) => [r._id, r]));

	// SPUs with a linked Particle device, for the X / Y board pickers
	const spus = (await Spu.find(
		{ 'particleLink.particleDeviceId': { $nin: [null, ''] } },
		{ udi: 1, 'particleLink.particleDeviceId': 1 }
	)
		.sort({ udi: 1 })
		.lean()) as any[];

	return {
		tools: JSON.parse(
			JSON.stringify(
				tools.map((t) => ({
					...t,
					runCount: runsByTool.get(t._id)?.count ?? 0,
					lastRunAt: runsByTool.get(t._id)?.at ?? null
				}))
			)
		),
		spus: spus.map((s) => ({ _id: String(s._id), udi: s.udi, deviceId: s.particleLink.particleDeviceId as string }))
	};
};

const DEVICE_ID = /^[0-9a-f]{24}$/i;

export const actions: Actions = {
	create: async ({ request, locals }) => {
		requirePermission(locals.user, 'equipment:write');
		await connectDB();
		const data = await request.formData();
		const name = data.get('name')?.toString().trim();
		if (!name) return fail(400, { error: 'Name is required' });

		const spus = (await Spu.find(
			{ 'particleLink.particleDeviceId': { $nin: [null, ''] } },
			{ udi: 1, 'particleLink.particleDeviceId': 1 }
		).lean()) as any[];
		const board = (field: string) => {
			const v = data.get(field)?.toString().trim() ?? '';
			const spu = spus.find((s) => s.particleLink.particleDeviceId === v);
			return { deviceId: v.toLowerCase(), spuId: spu ? String(spu._id) : null, label: spu?.udi ?? '' };
		};
		const xDevice = board('xDeviceId');
		const yDevice = board('yDeviceId');
		if (!DEVICE_ID.test(xDevice.deviceId) || !DEVICE_ID.test(yDevice.deviceId)) {
			return fail(400, { error: 'X and Y boards need a 24-character Particle device ID' });
		}
		if (xDevice.deviceId === yDevice.deviceId) return fail(400, { error: 'X and Y must be different boards' });

		const tool = await MetrologyTool.create({
			_id: generateId(),
			name,
			xDevice,
			yDevice,
			createdBy: { _id: locals.user!._id, username: locals.user!.username }
		});
		await AuditLog.create({
			_id: generateId(),
			action: 'INSERT',
			tableName: 'metrology_tools',
			recordId: tool._id,
			changedBy: locals.user?.username ?? locals.user?._id,
			changedAt: new Date(),
			newData: { name, xDeviceId: xDevice.deviceId, yDeviceId: yDevice.deviceId }
		});
		throw redirect(303, `/equipment/metrology/${tool._id}`);
	}
};
