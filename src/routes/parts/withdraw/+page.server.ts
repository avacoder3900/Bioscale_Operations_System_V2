import { fail } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, PartDefinition, InventoryTransaction } from '$lib/server/db';
import { withdrawPart, WithdrawError } from '$lib/server/services/inventory-withdraw';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'inventory:read');
	await connectDB();

	// Get all parts that have transaction history (scanned inventory)
	const txAgg = await InventoryTransaction.aggregate([
		{ $group: { _id: '$partDefinitionId', txCount: { $sum: 1 } } }
	]);
	const partIdsWithTx = txAgg.map((t: any) => t._id).filter(Boolean);

	const parts = await PartDefinition.find({ _id: { $in: partIdsWithTx } })
		.select('_id partNumber name category inventoryCount barcode')
		.sort({ partNumber: 1 })
		.lean();

	return {
		parts: JSON.parse(JSON.stringify(parts))
	};
};

export const actions: Actions = {
	withdraw: async ({ request, locals }) => {
		requirePermission(locals.user, 'inventory:write');
		await connectDB();

		const form = await request.formData();
		try {
			// Shared with the phone app (hub PRD 15 R9).
			const r = await withdrawPart(
				{ partId: form.get('partId')?.toString(), quantity: form.get('quantity')?.toString(), reason: form.get('reason')?.toString() },
				{ _id: locals.user!._id, username: locals.user!.username }
			);
			return { success: true, message: r.message };
		} catch (e) {
			if (e instanceof WithdrawError) return fail(e.status, { error: e.message });
			throw e;
		}
	}
};
