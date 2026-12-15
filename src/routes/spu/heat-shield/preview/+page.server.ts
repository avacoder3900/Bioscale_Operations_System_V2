import { fail } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection';
import { PartDefinition } from '$lib/server/db/models';
import { requirePermission } from '$lib/server/permissions';
import { componentView, serialize } from '$lib/server/heat-shield-page';
import { STRIP_PART_NUMBER, STRIPS_PER_CUT, loadCricutProcedure, planCut } from '$lib/server/services/heat-shield-strips';
import type { Actions, PageServerLoad } from './$types';

// Preview of /spu/heat-shield before SBA-SPU-005 exists: the same page, with the
// strip part stood in (8 in of PT-SPU-108 per strip, 0 on hand) and live tape stock.
// Nothing here writes to the database; Cut only reports what the real cut would do.

const PREVIEW_STRIP = { partNumber: STRIP_PART_NUMBER, name: 'Aluminum Heat Shield Strip', inventoryCount: 0 };
const PREVIEW_COMPONENTS = [{ partNumber: 'PT-SPU-108', perStrip: 8 }];

async function previewComponents() {
	const parts = await PartDefinition.find({ partNumber: { $in: PREVIEW_COMPONENTS.map((c) => c.partNumber) } })
		.select('partNumber name inventoryCount unitOfMeasure')
		.lean() as any[];
	return PREVIEW_COMPONENTS.flatMap((c) => {
		const part = parts.find((p) => p.partNumber === c.partNumber);
		return part ? [{ part, perStrip: c.perStrip }] : [];
	});
}

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'inventory:read');
	await connectDB();

	const [components, procedure] = await Promise.all([previewComponents(), loadCricutProcedure()]);
	return serialize({
		stripPartNumber: STRIP_PART_NUMBER,
		stripsPerCut: STRIPS_PER_CUT,
		strip: { id: null, ...PREVIEW_STRIP },
		components: components.map((c) => componentView(c.part, c.perStrip)),
		procedure,
		cuts: []
	});
};

export const actions: Actions = {
	cut: async ({ locals }) => {
		requirePermission(locals.user, 'inventory:read');
		await connectDB();
		const plan = planCut(await previewComponents());
		if (plan.short) return fail(400, { error: plan.short });
		return { success: true, message: plan.message };
	}
};
