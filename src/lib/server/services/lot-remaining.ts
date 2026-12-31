/**
 * Per-lot remaining quantity from the inventory ledger — the one place this
 * math lives (perf, 2026-09-30). Before, the bucket board computed it for the
 * shell + label + thermoseal lots and thermoseal-service computed it again for
 * the thermoseal lots alone, on the same page load: two extra round trips that
 * each summed every consumption/scrap row those lots have ever had.
 *
 * remaining = lot quantity − |Σ consumption + scrap rows on that lotId|.
 * The aggregate rides the { lotId, transactionType, quantity } index, so it is
 * an index-only scan, but it still grows with every cartridge ever scanned in
 * — call it once per request and share the rows.
 */
import { connectDB, ReceivingLot, InventoryTransaction } from '$lib/server/db';

export interface LotRemaining {
	partNumber: string;
	lotId: string;
	quantity: number;
	remaining: number;
	createdAt: Date | null;
}

/** Accepted (not rejected/returned) lots of the given parts, with what is left on each. */
export async function lotRemaining(partNumbers: string[]): Promise<LotRemaining[]> {
	await connectDB();
	if (partNumbers.length === 0) return [];
	const lots = await ReceivingLot.find({
		'part.partNumber': { $in: partNumbers },
		status: { $nin: ['rejected', 'returned'] }
	}).select('lotId part.partNumber quantity createdAt').lean() as any[];
	if (lots.length === 0) return [];
	const agg = await InventoryTransaction.aggregate([
		{ $match: { lotId: { $in: lots.map(l => l.lotId) }, transactionType: { $in: ['consumption', 'scrap'] } } },
		{ $group: { _id: '$lotId', total: { $sum: '$quantity' } } }
	]) as any[];
	const consumed = new Map<string, number>(agg.map(r => [String(r._id), Math.abs(Number(r.total ?? 0))]));
	return lots
		.filter(l => typeof l.part?.partNumber === 'string' && typeof l.lotId === 'string')
		.map(l => ({
			partNumber: l.part.partNumber as string,
			lotId: l.lotId as string,
			quantity: Number(l.quantity ?? 0),
			remaining: Number(l.quantity ?? 0) - (consumed.get(l.lotId) ?? 0),
			createdAt: l.createdAt ? new Date(l.createdAt) : null
		}));
}

export interface OpenLot {
	lotId: string;
	lotNumber: string;
	bagBarcode: string;
	partId: string;
	partNumber: string;
	quantity: number;
	remaining: number;
	uom: string;
	createdAt: Date | null;
	/**
	 * True for a lot received in a ROG session. Only these have a trustworthy
	 * `remaining`: older lots were drawn down for months by withdrawals that named
	 * no lot, so their figure reads high and nothing is refused on it.
	 */
	counted: boolean;
}

/**
 * Lots that are in stock: accepted into inventory and not used up. This is what
 * a withdrawal may draw from, so a lot still open in a receiving session (not
 * yet written to inventory) and a rejected lot are not here. Pass a filter to
 * look at one lot or one part; with none it is every lot in stock, oldest first.
 */
export async function openLots(filter: Record<string, unknown> = {}, opts: { includeEmpty?: boolean } = {}): Promise<OpenLot[]> {
	await connectDB();
	const lots = await ReceivingLot.find({ ...filter, status: 'accepted' })
		.select('lotId lotNumber bagBarcode part quantity uom createdAt rogSessionId').sort({ createdAt: 1 }).lean() as any[];
	if (lots.length === 0) return [];
	const agg = await InventoryTransaction.aggregate([
		{ $match: { lotId: { $in: lots.map(l => l.lotId) }, transactionType: { $in: ['consumption', 'scrap'] } } },
		{ $group: { _id: '$lotId', total: { $sum: '$quantity' } } }
	]) as any[];
	const consumed = new Map<string, number>(agg.map(r => [String(r._id), Math.abs(Number(r.total ?? 0))]));
	return lots
		.filter(l => typeof l.lotId === 'string' && l.part?._id)
		.map(l => ({
			lotId: l.lotId as string,
			lotNumber: String(l.lotNumber ?? ''),
			bagBarcode: String(l.bagBarcode ?? ''),
			partId: String(l.part._id),
			partNumber: String(l.part.partNumber ?? ''),
			quantity: Number(l.quantity ?? 0),
			remaining: Number(l.quantity ?? 0) - (consumed.get(l.lotId) ?? 0),
			uom: String(l.uom ?? 'ea'),
			createdAt: l.createdAt ? new Date(l.createdAt) : null,
			counted: !!l.rogSessionId
		}))
		// An older lot stays pickable at zero: its count is not reliable enough to hide it.
		.filter(l => opts.includeEmpty || !l.counted || l.remaining > 0);
}

/** The oldest lot of `partNumber` that still has something left (FIFO), or null. */
export function fifoLot(rows: LotRemaining[], partNumber: string): { lotId: string; remaining: number } | null {
	const hit = rows
		.filter(r => r.partNumber === partNumber && r.remaining > 0)
		.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0))[0];
	return hit ? { lotId: hit.lotId, remaining: hit.remaining } : null;
}

/** Lots with stock, per part, largest remaining first — the shape the board's lot pickers use. */
export function lotsWithStock(rows: LotRemaining[], partNumbers: string[]): Record<string, { lotId: string; remaining: number }[]> {
	const out: Record<string, { lotId: string; remaining: number }[]> = Object.fromEntries(partNumbers.map(p => [p, []]));
	for (const r of rows) {
		if (!out[r.partNumber] || r.remaining <= 0) continue;
		out[r.partNumber].push({ lotId: r.lotId, remaining: r.remaining });
	}
	for (const pn of partNumbers) out[pn].sort((a, b) => b.remaining - a.remaining);
	return out;
}
