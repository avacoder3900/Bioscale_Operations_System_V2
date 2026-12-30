/**
 * Take stock off the shelf by hand (hub PRD 15 R9). One function for the desktop
 * page (/parts/withdraw) and the phone app (/app/inventory), so a manual deduct is
 * recorded the same way wherever it is made: one `consumption` transaction and
 * one audit row.
 */
import { PartDefinition, AuditLog, generateId } from '$lib/server/db';
import { recordTransaction } from '$lib/server/services/inventory-transaction';

export class WithdrawError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
	}
}

export type WithdrawInput = { partId?: string | null; quantity?: string | number | null; reason?: string | null };
export type WithdrawResult = { partNumber: string; name: string; quantity: number; newCount: number | null; message: string };

export async function withdrawPart(input: WithdrawInput, user: { _id: string; username: string }): Promise<WithdrawResult> {
	const partId = input.partId?.toString().trim();
	const qtyStr = input.quantity?.toString().trim();
	const reason = input.reason?.toString().trim();

	if (!partId) throw new WithdrawError(400, 'Select a part');
	if (!qtyStr || isNaN(Number(qtyStr)) || Number(qtyStr) <= 0) {
		throw new WithdrawError(400, 'Enter a valid quantity greater than 0');
	}
	if (!reason) throw new WithdrawError(400, 'Provide a reason');

	const quantity = Number(qtyStr);

	const part = (await PartDefinition.findById(partId).lean()) as any;
	if (!part) throw new WithdrawError(404, 'Part not found');

	const txId = await recordTransaction({
		transactionType: 'consumption',
		partDefinitionId: partId,
		quantity,
		operatorId: user._id,
		operatorUsername: user.username,
		notes: `Withdraw: ${reason}`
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
			reason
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
		message: `Withdrew ${quantity} of ${part.partNumber} — ${part.name}. New stock: ${newCount ?? '?'}`
	};
}
