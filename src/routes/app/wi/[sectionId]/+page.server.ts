// Hub PRD 15 R16–R17: one section, read a step at a time. Read-only.
import { error } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db/connection';
import { PartDefinition } from '$lib/server/db/models';
import { getDeviceAssemblyWI, sectionLabel } from '$lib/server/services/device-assembly-wi';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	const wi = await getDeviceAssemblyWI();
	const section = (wi?.sections ?? []).find((s: any) => String(s._id) === params.sectionId);
	if (!section) error(404, 'Section not found');

	// Live on-hand counts for the linked materials of this section.
	const ids = new Set<string>();
	for (const st of section.steps ?? []) for (const m of st.materials ?? []) if (m.partDefinitionId) ids.add(m.partDefinitionId);
	const stock: Record<string, number> = {};
	if (ids.size) {
		const parts = await PartDefinition.find({ _id: { $in: [...ids] } }).select('inventoryCount').lean();
		for (const p of parts as any[]) stock[String(p._id)] = p.inventoryCount ?? 0;
	}

	return {
		section: {
			id: String(section._id),
			label: sectionLabel(section),
			title: section.type === 'procedure' ? '' : (section.title ?? ''),
			notesHtml: section.notesHtml ?? '',
			steps: (section.steps ?? []).map((st: any) => ({
				id: String(st._id),
				stepNumber: st.stepNumber,
				title: st.title ?? '',
				instructionsHtml: st.instructionsHtml ?? '',
				requiresEsd: Boolean(st.requiresEsd),
				images: (st.images ?? []).map((im: any) => ({ id: String(im._id), url: im.url, alt: im.alt ?? '', caption: im.caption ?? '' })),
				materials: (st.materials ?? []).map((m: any) => ({
					id: String(m._id),
					kind: m.kind ?? 'part',
					partNumber: m.partNumber ?? null,
					name: m.name,
					quantity: m.quantity ?? 1,
					unit: m.unit ?? 'ea',
					onHand: m.partDefinitionId ? (stock[m.partDefinitionId] ?? null) : null
				}))
			}))
		}
	};
};
