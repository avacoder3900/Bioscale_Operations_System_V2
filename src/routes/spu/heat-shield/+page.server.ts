import { fail } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection';
import { requirePermission } from '$lib/server/permissions';
import { componentView, serialize } from '$lib/server/heat-shield-page';
import {
	STRIP_PART_NUMBER,
	STRIPS_PER_CUT,
	StripError,
	cutStrips,
	loadCricutProcedure,
	loadStripPart,
	recentCuts
} from '$lib/server/services/heat-shield-strips';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'inventory:read');
	await connectDB();

	const [loaded, procedure] = await Promise.all([loadStripPart(), loadCricutProcedure()]);
	const cuts = loaded ? await recentCuts(String(loaded.strip._id)) : [];

	return serialize({
		stripPartNumber: STRIP_PART_NUMBER,
		stripsPerCut: STRIPS_PER_CUT,
		strip: loaded
			? { id: String(loaded.strip._id), partNumber: loaded.strip.partNumber, name: loaded.strip.name, inventoryCount: loaded.strip.inventoryCount ?? 0 }
			: null,
		components: (loaded?.components ?? []).map((c) => componentView(c.part, c.perStrip)),
		procedure,
		cuts: (cuts as any[]).map((t) => ({
			id: String(t._id),
			quantity: t.quantity,
			previousQuantity: t.previousQuantity,
			newQuantity: t.newQuantity,
			by: t.operatorUsername ?? t.performedBy ?? null,
			at: t.performedAt
		}))
	});
};

export const actions: Actions = {
	cut: async ({ locals }) => {
		requirePermission(locals.user, 'inventory:write');
		await connectDB();
		try {
			const message = await cutStrips({ _id: locals.user!._id, username: locals.user!.username });
			return { success: true, message };
		} catch (e) {
			if (e instanceof StripError) return fail(400, { error: e.message });
			throw e;
		}
	}
};
