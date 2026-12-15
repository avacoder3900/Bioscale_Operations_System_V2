// Heat Shield Strips page data, shared by the page component and its server load.

export type TapeView = { id: string; partNumber: string; name: string; unit: string; inventoryCount: number };

export type HeatShieldPageData = {
	tape: TapeView | null;
	perSpu: number;
	procedure: { steps: any[] } | null;
};
