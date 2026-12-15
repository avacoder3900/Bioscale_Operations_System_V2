// Heat Shield Strips page data, shared by the page component and its server loads.

export type StripView = { id: string | null; partNumber: string; name: string; inventoryCount: number };
export type ComponentView = { id: string; partNumber: string; name: string; unit: string; inventoryCount: number; perStrip: number; perCut: number };
export type ProcedureView = { label: string; steps: any[] } | null;
export type CutView = { id: string; quantity: number; previousQuantity: number; newQuantity: number; by: string | null; at: string };

export type HeatShieldPageData = {
	stripPartNumber: string;
	stripsPerCut: number;
	strip: StripView | null;
	components: ComponentView[];
	procedure: ProcedureView;
	cuts: CutView[];
};
