// Hub PRD 15 R13–R14: one unit, and sending it to servicing.
import { error, fail } from '@sveltejs/kit';
import { hasPermission, requirePermission } from '$lib/server/permissions';
import { connectDB, Spu } from '$lib/server/db';
import { normalizeSpuStatus } from '$lib/server/spu-status';
import { openServiceRecord, SpuServiceError } from '$lib/server/services/spu-service';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	const spu = (await Spu.findById(params.spuId).select('udi status serviceRecords').lean()) as any;
	if (!spu) error(404, 'SPU not found');

	const open = (spu.serviceRecords ?? []).find((r: any) => r.status === 'open') ?? null;

	return {
		spu: { id: String(spu._id), udi: spu.udi ?? '', status: normalizeSpuStatus(spu.status) },
		openService: open
			? {
					cycle: open.cycle ?? null,
					issue: open.issue ?? '',
					initialTestPlan: open.initialTestPlan ?? '',
					openedBy: open.openedBy?.username ?? null,
					openedAt: open.openedAt ? new Date(open.openedAt).toISOString() : null
				}
			: null,
		canService: hasPermission(locals.user, 'spu:write')
	};
};

export const actions: Actions = {
	service: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();
		const form = await request.formData();
		try {
			// The same function the desktop unit page's openService action calls.
			await openServiceRecord(
				params.spuId,
				{ issue: form.get('issue')?.toString(), initialTestPlan: form.get('initialTestPlan')?.toString() },
				{ _id: locals.user!._id, username: locals.user!.username }
			);
		} catch (e) {
			if (e instanceof SpuServiceError) return fail(e.status, { error: e.message });
			throw e;
		}
		return { success: true, message: 'Sent to servicing' };
	}
};
