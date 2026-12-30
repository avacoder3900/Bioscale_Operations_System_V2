// Hub PRD 15 R15: the sections of the SPU assembly work instruction.
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db/connection';
import { getDeviceAssemblyWI, sectionLabel } from '$lib/server/services/device-assembly-wi';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	const wi = await getDeviceAssemblyWI();
	if (!wi) return { wi: null };

	return {
		wi: {
			title: wi.title as string,
			documentNumber: wi.documentNumber as string,
			currentVersion: wi.currentVersion as number,
			sections: (wi.sections ?? []).map((s: any) => ({
				id: String(s._id),
				label: sectionLabel(s),
				title: s.type === 'procedure' ? '' : (s.title ?? ''),
				steps: (s.steps ?? []).length
			}))
		}
	};
};
