/**
 * Wax source lots (WAX-FLOW-3), shared by the wax wizard and the Robot Arm
 * Experimental (Step Program) run since 2026-12-10, so both list, find and
 * check a lot the same way.
 *
 * A wax lot is either an in-house WaxBatch (made at Wax Creation; keyed by
 * lotBarcode, else lotNumber) or a purchased PT-CT-114 ReceivingLot (keyed by
 * lotId; 12,000 µL per tube less consumedUl). The chosen key is stored as
 * WaxFillingRun.waxSourceLot and stamped on each filled cart's
 * waxFilling.waxSourceLot (advanceCartsToWaxFilled / storeDeckAndComplete).
 */
import { connectDB, ManufacturingSettings, ReceivingLot, WaxBatch } from '$lib/server/db';

export const WAX_TUBE_PART_NUMBER = 'PT-CT-114'; // purchased 15ml wax tubes (ReceivingLot source)
/** µL in one purchased PT-CT-114 tube. */
export const WAX_TUBE_UL = 12000;

export interface WaxLotOption {
	barcode: string;
	label: string;
	remainingVolumeUl: number;
	source: 'wax_batch' | 'receiving_lot';
}

/** The wizard's tube volume: wax per cart × carts + dead volume (ManufacturingSettings.waxFilling). */
export function computeFillVolumeUl(waxSettings: any, plannedCount: number): number {
	const perCart = Number(waxSettings?.waxPerCartridgeUl ?? 19.2);
	const dead = Number(waxSettings?.waxFillDeadVolumeUl ?? 80);
	return Math.ceil(perCart * Math.max(1, plannedCount) + dead);
}

/** The Wax Lot menu: lots with wax left, in-house first, newest first. */
export async function listWaxLots(): Promise<WaxLotOption[]> {
	await connectDB();
	const [batches, receiving] = await Promise.all([
		WaxBatch.find({ remainingVolumeUl: { $gt: 0 } })
			.select('lotNumber lotBarcode remainingVolumeUl initialVolumeUl createdAt')
			.sort({ createdAt: -1 }).lean().catch(() => []),
		ReceivingLot.find({
			'part.partNumber': WAX_TUBE_PART_NUMBER,
			status: { $in: ['accepted', 'in_progress'] },
			quantity: { $gt: 0 }
		}).select('lotId lotNumber quantity consumedUl createdAt').sort({ createdAt: -1 }).lean().catch(() => [])
	]);
	return [
		...(batches as any[]).map((b: any) => ({
			barcode: String(b.lotBarcode || b.lotNumber),
			label: `${b.lotNumber} (in-house)`,
			remainingVolumeUl: Number(b.remainingVolumeUl ?? 0),
			source: 'wax_batch' as const
		})),
		...(receiving as any[]).map((l: any) => ({
			barcode: String(l.lotId),
			label: `${l.lotNumber || l.lotId} (purchased)`,
			remainingVolumeUl: Math.max(0, Number(l.quantity ?? 0) * WAX_TUBE_UL - Number(l.consumedUl ?? 0)),
			source: 'receiving_lot' as const
		}))
	].filter((l) => l.remainingVolumeUl > 0);
}

/** µL left on the lot this key names, or null when no wax lot has that key. */
export async function waxLotRemainingUl(lot: string): Promise<number | null> {
	await connectDB();
	const [batch, receiving] = await Promise.all([
		WaxBatch.findOne({ $or: [{ lotBarcode: lot }, { lotNumber: lot }] }).select('remainingVolumeUl lotNumber').lean() as any,
		ReceivingLot.findOne({
			$or: [{ lotId: lot }, { bagBarcode: lot }, { lotNumber: lot }],
			'part.partNumber': WAX_TUBE_PART_NUMBER
		}).select('quantity consumedUl lotNumber lotId').lean() as any
	]);
	if (batch) return Number(batch.remainingVolumeUl ?? 0);
	if (receiving) return Math.max(0, Number(receiving.quantity ?? 0) * WAX_TUBE_UL - Number(receiving.consumedUl ?? 0));
	return null;
}

/** The wax a run of `plannedCount` carts needs, by the wizard's formula and settings. */
export async function waxRunFillVolumeUl(plannedCount: number): Promise<number> {
	await connectDB();
	const s = (await ManufacturingSettings.findById('default').select('waxFilling').lean()) as any;
	return computeFillVolumeUl(s?.waxFilling, plannedCount);
}

/**
 * Setup's Wax Lot (Robot Arm Run page): the lot to save, or why not. Blank
 * clears it; the saved lot is kept as is (an emptied lot must not block the
 * other Setup fields); a new one must be on the Wax Lot menu (found, wax left).
 */
export async function setupWaxLot(raw: unknown, saved: string | null): Promise<{ lot: string | null } | { error: string; status: number }> {
	const lot = String(raw ?? '').trim().slice(0, 100) || null;
	if (!lot || lot === saved) return { lot };
	const remaining = await waxLotRemainingUl(lot);
	if (remaining === null) return { error: `Wax Lot ${lot} Not Found`, status: 404 };
	if (remaining <= 0) return { error: `Wax Lot ${lot} Is Empty`, status: 400 };
	return { lot };
}

/**
 * The Experimental run's lot check at Start, the wizard's recordWaxPrep check:
 * a lot is chosen, it exists, and it holds the run's wax. Null = fine.
 */
export async function waxLotProblem(lot: string | null | undefined, plannedCount: number): Promise<string | null> {
	const key = String(lot ?? '').trim();
	if (!key) return 'No Wax Lot Chosen';
	const remaining = await waxLotRemainingUl(key);
	if (remaining === null) return `Wax Lot ${key} Not Found`;
	const need = await waxRunFillVolumeUl(plannedCount);
	if (remaining < need) return `Wax Lot ${key} Has ${remaining} µL, Run Needs ${need} µL`;
	return null;
}
