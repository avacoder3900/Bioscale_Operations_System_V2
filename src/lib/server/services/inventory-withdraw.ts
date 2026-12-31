/**
 * Take stock off the shelf by hand (hub PRD 15 R9). One function for the desktop
 * page (/parts/withdraw) and the phone app (/app/inventory), so a manual deduct is
 * recorded the same way wherever it is made: one `consumption` transaction and
 * one audit row.
 *
 * A withdrawal may name the lot it comes out of (the lot's scanned barcode or
 * its lot number). Then the transaction carries that lot, so what is left on
 * the lot (lot-remaining.ts) goes down with the part's stock count, and the
 * withdrawal is refused when the lot does not hold that much. That refusal is
 * only for lots received in a ROG session; an older lot is recorded on the
 * transaction and nothing more is asked of it.
 */
import { PartDefinition, ReceivingLot, AuditLog, generateId } from '$lib/server/db';
import { recordTransaction } from '$lib/server/services/inventory-transaction';
import { openLots } from '$lib/server/services/lot-remaining';

export class WithdrawError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
	}
}

export type WithdrawInput = { partId?: string | null; quantity?: string | number | null; reason?: string | null; lot?: string | null };
export type WithdrawResult = {
	partNumber: string; name: string; quantity: number; newCount: number | null; message: string;
	lotNumber?: string; lotRemaining?: number;
};

/** The lot a scanned barcode or typed lot number means, when it can be drawn from. */
async function resolveLot(code: string) {
	const found = await ReceivingLot.findOne({ $or: [{ lotId: code }, { bagBarcode: code }, { lotNumber: code.toUpperCase() }] })
		.select('lotId lotNumber status').lean() as any;
	if (!found) throw new WithdrawError(404, `No lot ${code}`);
	const name = found.lotNumber || found.lotId;
	if (found.status === 'in_progress') throw new WithdrawError(400, `Lot ${name} is not in inventory yet. Its receiving session is still open.`);
	if (found.status !== 'accepted') throw new WithdrawError(400, `Lot ${name} is ${found.status} and cannot be withdrawn from`);
	const [lot] = await openLots({ lotId: found.lotId }, { includeEmpty: true });
	if (!lot) throw new WithdrawError(400, `Lot ${name} has no part`);
	return lot;
}

export async function withdrawPart(input: WithdrawInput, user: { _id: string; username: string }): Promise<WithdrawResult> {
	let partId = input.partId?.toString().trim();
	const qtyStr = input.quantity?.toString().trim();
	const reason = input.reason?.toString().trim();
	const lotCode = input.lot?.toString().trim();

	if (!partId && !lotCode) throw new WithdrawError(400, 'Select a part');
	if (!qtyStr || isNaN(Number(qtyStr)) || Number(qtyStr) <= 0) {
		throw new WithdrawError(400, 'Enter a valid quantity greater than 0');
	}
	if (!reason) throw new WithdrawError(400, 'Provide a reason');

	const quantity = Number(qtyStr);

	const lot = lotCode ? await resolveLot(lotCode) : null;
	if (lot) {
		const lotName = lot.lotNumber || lot.lotId;
		if (partId && partId !== lot.partId) throw new WithdrawError(400, `Lot ${lotName} holds ${lot.partNumber}, not the selected part`);
		// Older lots are tracked, not policed: their remaining was never kept, so it cannot refuse anything.
		if (lot.counted && quantity > lot.remaining) throw new WithdrawError(400, `Lot ${lotName} has ${Math.max(0, lot.remaining)} left, not ${quantity}`);
		partId = lot.partId;
	}
	if (!partId) throw new WithdrawError(400, 'Select a part');

	const part = (await PartDefinition.findById(partId).lean()) as any;
	if (!part) throw new WithdrawError(404, 'Part not found');

	const txId = await recordTransaction({
		transactionType: 'consumption',
		partDefinitionId: partId,
		lotId: lot?.lotId,
		quantity,
		operatorId: user._id,
		operatorUsername: user.username,
		notes: lot ? `Withdraw from lot ${lot.lotNumber || lot.lotId}: ${reason}` : `Withdraw: ${reason}`
	});

	await AuditLog.create({
		_id: generateId(),
		tableName: 'inventory_transactions',
		recordId: txId,
		action: 'INSERT',
		newData: {
			transactionType: 'consumption',
			partNumber: part.partNumber,
			partName: part.name,
			quantity,
			reason,
			...(lot ? { lotId: lot.lotId, lotNumber: lot.lotNumber, ...(lot.counted ? { lotRemainingAfter: lot.remaining - quantity } : {}) } : {})
		},
		changedAt: new Date(),
		changedBy: user.username
	});

	const updatedPart = (await PartDefinition.findById(partId).select('inventoryCount').lean()) as any;
	const newCount = updatedPart?.inventoryCount ?? null;

	return {
		partNumber: part.partNumber,
		name: part.name,
		quantity,
		newCount,
		...(lot ? { lotNumber: lot.lotNumber || lot.lotId, ...(lot.counted ? { lotRemaining: lot.remaining - quantity } : {}) } : {}),
		message: lot && !lot.counted
			? `Withdrew ${quantity} of ${part.partNumber} — ${part.name} from lot ${lot.lotNumber || lot.lotId}. New stock: ${newCount ?? '?'}`
			: lot
			? `Withdrew ${quantity} of ${part.partNumber} — ${part.name} from lot ${lot.lotNumber || lot.lotId}. Left on lot: ${lot.remaining - quantity}. New stock: ${newCount ?? '?'}`
			: `Withdrew ${quantity} of ${part.partNumber} — ${part.name}. New stock: ${newCount ?? '?'}`
	};
}
