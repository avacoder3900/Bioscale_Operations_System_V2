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

const isCricutSection = (s: any) => s.type === 'procedure' && /heat shield/i.test(`${s.title ?? ''} ${s.tabLabel ?? ''}`);

/**
 * Work instruction preview (?preview=heat-shield): the SPU WI as it will read once the
 * heat shield is folded into Sub-Assembly 2. The Cricut tab is gone (its steps live on
 * the Heat Shield Strips page), "Verify Heat Shield on Heater Block" loses its Yes/No
 * question and takes one SBA-SPU-005 strip per SPU. Works on a copy; nothing is saved.
 */
export function withStripPreview(wi: any, stock: Record<string, any>): any {
	if (!wi) return wi;
	const copy = structuredClone(wi);
	const cricutIds = new Set(copy.sections.filter(isCricutSection).map((s: any) => s._id));
	copy.sections = copy.sections.filter((s: any) => !cricutIds.has(s._id));

	const section = copy.sections.find((s: any) => s.type === 'subassembly' && s.steps.some((st: any) => /heat shield/i.test(st.title ?? '')));
	const step = section?.steps.find((st: any) => /heat shield/i.test(st.title ?? ''));
	if (!step) return copy;
	if (step.branch && cricutIds.has(step.branch.noSectionId)) step.branch = null;
	step.instructionsHtml = String(step.instructionsHtml ?? '')
		.replace(/before the build, using the Cricut: Heat Shield tab\./, 'before the build, using a strip cut on the Heat Shield Strips page.')
		.replace(/prepare a new one per the Cricut: Heat Shield tab before continuing\./, 'tape a new strip onto it before continuing.');
	step.heatShieldStrips = true;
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
