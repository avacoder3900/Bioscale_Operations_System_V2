import { PartDefinition } from '$lib/server/db/models';
import { getDeviceAssemblyWI } from '$lib/server/services/device-assembly-wi';
import { TAPE_PART_NUMBER, isCricutSection } from '$lib/heat-shield/heat-shield';

export async function loadTape(): Promise<any | null> {
	return PartDefinition.findOne({ partNumber: TAPE_PART_NUMBER })
		.select('partNumber name inventoryCount unitOfMeasure')
		.lean();
}

/** The Cricut cutting steps, stored in the WI procedure "Cricut: Heat Shield". */
export async function loadCricutProcedure(): Promise<{ steps: any[] } | null> {
	const wi = await getDeviceAssemblyWI();
	const section = (wi?.sections ?? []).find(isCricutSection);
	return section ? { steps: section.steps ?? [] } : null;
}
