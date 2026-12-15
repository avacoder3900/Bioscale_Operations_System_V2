import { STRIPS_PER_CUT } from '$lib/server/services/heat-shield-strips';
import type { ComponentView, HeatShieldPageData } from '$lib/heat-shield/types';

// Shapes the Heat Shield Strips page data, for the real page and its preview.

export function componentView(part: any, perStrip: number): ComponentView {
	return {
		id: String(part._id),
		partNumber: part.partNumber,
		name: part.name,
		unit: part.unitOfMeasure ?? 'ea',
		inventoryCount: part.inventoryCount ?? 0,
		perStrip,
		perCut: perStrip * STRIPS_PER_CUT
	};
}

export function serialize(data: HeatShieldPageData): HeatShieldPageData {
	return JSON.parse(JSON.stringify(data));
}

export const PREVIEW_PARAM = 'heat-shield';
const PREVIEW_STRIP_ID = 'preview-SBA-SPU-005';

/**
 * Work instruction preview (?preview=heat-shield): the SPU WI as it will read once the
 * strip part exists and is on Sub-Assembly 2 "Verify Heat Shield", 1 per SPU. Works on a
 * copy of the WI; nothing is saved.
 */
export function withStripPreview(wi: any, stock: Record<string, any>): any {
	if (!wi) return wi;
	const copy = structuredClone(wi);
	const section = copy.sections.find((s: any) => s.type === 'subassembly' && s.steps.some((st: any) => /heat shield/i.test(st.title ?? '')));
	const step = section?.steps.find((st: any) => /heat shield/i.test(st.title ?? ''));
	if (!step) return copy;
	step.materials = [
		...(step.materials ?? []),
		{
			_id: 'preview-heat-shield-strip',
			kind: 'part',
			partNumber: 'SBA-SPU-005',
			partDefinitionId: PREVIEW_STRIP_ID,
			name: 'Aluminum Heat Shield Strip',
			quantity: 1,
			unit: 'ea',
			deductFromInventory: true,
			notes: '',
			rawText: ''
		}
	];
	stock[PREVIEW_STRIP_ID] = { inventoryCount: 0, name: 'Aluminum Heat Shield Strip', partNumber: 'SBA-SPU-005', unitOfMeasure: 'ea' };
	return copy;
}
