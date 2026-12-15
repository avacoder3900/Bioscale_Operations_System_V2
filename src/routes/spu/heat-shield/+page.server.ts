import { connectDB } from '$lib/server/db/connection';
import { requirePermission } from '$lib/server/permissions';
import { loadCricutProcedure, loadTape } from '$lib/server/services/heat-shield-strips';
import { TAPE_PER_SPU } from '$lib/heat-shield/heat-shield';
import type { HeatShieldPageData } from '$lib/heat-shield/types';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'inventory:read');
	await connectDB();

	const [tape, procedure] = await Promise.all([loadTape(), loadCricutProcedure()]);
	const data: HeatShieldPageData = {
		tape: tape
			? { id: String(tape._id), partNumber: tape.partNumber, name: tape.name, unit: tape.unitOfMeasure ?? 'in', inventoryCount: tape.inventoryCount ?? 0 }
			: null,
		perSpu: TAPE_PER_SPU,
		procedure
	};
	return JSON.parse(JSON.stringify(data)) as HeatShieldPageData;
};
