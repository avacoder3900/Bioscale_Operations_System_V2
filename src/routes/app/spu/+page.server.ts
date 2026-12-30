// Hub PRD 15 R12: every unit, for search.
import { requirePermission } from '$lib/server/permissions';
import { connectDB, Spu } from '$lib/server/db';
import { normalizeSpuStatus } from '$lib/server/spu-status';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	// Projection matters: the unit document carries large arrays the list never shows.
	const spus = (await Spu.find().select('udi status').sort({ createdAt: -1 }).lean()) as any[];

	return {
		spus: spus.map((s) => ({ id: String(s._id), udi: s.udi ?? '', status: normalizeSpuStatus(s.status) }))
	};
};
