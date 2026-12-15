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
