import { TAPE_PER_SPU, isCricutSection } from '$lib/server/services/heat-shield-strips';

export const PREVIEW_PARAM = 'heat-shield';

/**
 * Work instruction preview (?preview=heat-shield): the SPU WI as it will read once the
 * heat shield is part of Sub-Assembly 2. The Cricut tab is gone (its steps are on the
 * Heat Shield Strips page), and "Verify Heat Shield on Heater Block" loses its Yes/No
 * question, lists 8 in of the foil tape per SPU and gets a Verify Heat Shield button.
 * Works on a copy of the WI; nothing is saved.
 */
export function withHeatShieldPreview(wi: any, stock: Record<string, any>, tape: any | null): any {
	if (!wi) return wi;
	const copy = structuredClone(wi);
	const cricutIds = new Set(copy.sections.filter(isCricutSection).map((s: any) => s._id));
	copy.sections = copy.sections.filter((s: any) => !cricutIds.has(s._id));

	const section = copy.sections.find((s: any) => s.type === 'subassembly' && s.steps.some((st: any) => /heat shield/i.test(st.title ?? '')));
	const step = section?.steps.find((st: any) => /heat shield/i.test(st.title ?? ''));
	if (!step || !tape) return copy;

	if (step.branch && cricutIds.has(step.branch.noSectionId)) step.branch = null;
	step.instructionsHtml = String(step.instructionsHtml ?? '')
		.replace(/before the build, using the Cricut: Heat Shield tab\./, 'before the build, using a strip cut on the Heat Shield Strips page.')
		.replace(/prepare a new one per the Cricut: Heat Shield tab before continuing\./, 'tape a new strip onto it before continuing.')
		+ '<p>If there is no heat shield on the heater block, click the Heat Shield Strips button for instructions on cutting more.</p>';

	const tapeId = String(tape._id);
	const unit = tape.unitOfMeasure ?? 'in';
	step.materials = [
		...(step.materials ?? []),
		{
			_id: 'preview-heat-shield-tape',
			kind: 'part',
			partNumber: tape.partNumber,
			partDefinitionId: tapeId,
			name: tape.name,
			quantity: TAPE_PER_SPU,
			unit,
			deductFromInventory: true,
			notes: '',
			rawText: ''
		}
	];
	step.heatShieldVerify = { materialId: 'preview-heat-shield-tape', quantity: TAPE_PER_SPU, unit, onHand: tape.inventoryCount ?? 0 };
	stock[tapeId] = { inventoryCount: tape.inventoryCount ?? 0, name: tape.name, partNumber: tape.partNumber, unitOfMeasure: unit };
	return copy;
}
