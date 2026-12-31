// Hub PRD 15 R7–R11: take stock off the shelf from the phone.
import { fail } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, PartDefinition } from '$lib/server/db';
import { withdrawPart, WithdrawError } from '$lib/server/services/inventory-withdraw';
import { openLots } from '$lib/server/services/lot-remaining';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'inventory:read');
	await connectDB();

	const [parts, lots] = await Promise.all([
		PartDefinition.find({ isActive: { $ne: false } })
			.select('_id partNumber name category inventoryCount unitOfMeasure')
			.sort({ partNumber: 1 })
			.lean(),
		openLots()
	]);

	return { parts: JSON.parse(JSON.stringify(parts)), lots: JSON.parse(JSON.stringify(lots)) };
};

export const actions: Actions = {
	deduct: async ({ request, locals }) => {
		requirePermission(locals.user, 'inventory:write');
		await connectDB();

		const form = await request.formData();
		const pick = form.get('reason')?.toString().trim() ?? '';
		const note = form.get('note')?.toString().trim() ?? '';
		if (pick === 'Other' && !note) return fail(400, { error: 'Add a note for Other' });
		const reason = pick === 'Other' ? note : note ? `${pick}: ${note}` : pick;

		try {
			// The same function the desktop page /parts/withdraw calls: one transaction, one audit row.
			const r = await withdrawPart(
				{ partId: form.get('partId')?.toString(), quantity: form.get('quantity')?.toString(), reason, lot: form.get('lot')?.toString() },
				{ _id: locals.user!._id, username: locals.user!.username }
			);
			return { success: true, partId: form.get('partId')?.toString(), newCount: r.newCount, message: r.lotNumber && r.lotRemaining == null
				? `Took ${r.quantity} of ${r.partNumber} from lot ${r.lotNumber}. On hand: ${r.newCount ?? '?'}`
				: r.lotNumber
				? `Took ${r.quantity} of ${r.partNumber} from lot ${r.lotNumber}. Left on lot: ${r.lotRemaining}. On hand: ${r.newCount ?? '?'}`
				: `Took ${r.quantity} of ${r.partNumber}. On hand: ${r.newCount ?? '?'}` };
		} catch (e) {
			if (e instanceof WithdrawError) return fail(e.status, { error: e.message });
			throw e;
		}
	}
};
