import { PartDefinition } from '$lib/server/db/models';
import { getDeviceAssemblyWI } from '$lib/server/services/device-assembly-wi';

// Heater Block heat shield: each SPU uses one 8 in strip of the 3M 427 aluminum foil
// tape (PT-SPU-108, tracked in inches), taken off stock when Sub-Assembly 2
// "Verify Heat Shield on Heater Block" is verified. The strips are cut on the Cricut
// in batches of 7 per mat (Cricut Directions For Cutting).

export const TAPE_PART_NUMBER = 'PT-SPU-108';
export const TAPE_PER_SPU = 8;

export async function loadTape(): Promise<any | null> {
	return PartDefinition.findOne({ partNumber: TAPE_PART_NUMBER })
		.select('partNumber name inventoryCount unitOfMeasure')
		.lean();
}

export const isCricutSection = (s: any) => s.type === 'procedure' && /heat shield/i.test(`${s.title ?? ''} ${s.tabLabel ?? ''}`);

/** The Cricut cutting steps, stored in the WI section "Cricut: Heat Shield". */
export async function loadCricutProcedure(): Promise<{ steps: any[] } | null> {
	const wi = await getDeviceAssemblyWI();
	const section = (wi?.sections ?? []).find(isCricutSection);
	return section ? { steps: section.steps ?? [] } : null;
}
