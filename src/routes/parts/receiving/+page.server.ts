import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, RogSession, PurchaseOrder, ReceivingLot } from '$lib/server/db';
import { openSession, RogError } from '$lib/server/services/rog';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'inventory:read');
	await connectDB();

	const sessions = await RogSession.find({ status: { $ne: 'voided' } })
		.select('sessionNumber status openedAt openedBy closedAt closedBy')
		.sort({ openedAt: -1 }).limit(40).lean() as any[];
	const ids = sessions.map((s) => String(s._id));

	const [pos, lotCounts] = await Promise.all([
		PurchaseOrder.find({ rogSessionIds: { $in: ids } }).select('rogSessionIds poNumber supplierName').lean() as Promise<any[]>,
		ReceivingLot.aggregate([
			{ $match: { rogSessionId: { $in: ids } } },
			{ $group: { _id: '$rogSessionId', n: { $sum: 1 } } }
		]) as Promise<any[]>
	]);
	const lotsBySession = new Map(lotCounts.map((r) => [String(r._id), Number(r.n)]));

	const rows = sessions.map((s) => {
		const mine = pos.filter((p) => (p.rogSessionIds ?? []).includes(String(s._id)));
		return {
			id: String(s._id),
			sessionNumber: s.sessionNumber,
			status: s.status,
			openedAt: s.openedAt ?? null,
			openedBy: s.openedBy?.username ?? '',
			closedAt: s.closedAt ?? null,
			poCount: mine.length,
			suppliers: [...new Set(mine.map((p) => p.supplierName).filter(Boolean))],
			lotCount: lotsBySession.get(String(s._id)) ?? 0
		};
	});

	return {
		open: JSON.parse(JSON.stringify(rows.filter((r) => r.status === 'open'))),
		closed: JSON.parse(JSON.stringify(rows.filter((r) => r.status === 'closed')))
	};
};

export const actions: Actions = {
	start: async ({ locals }) => {
		requirePermission(locals.user, 'inventory:write');
		let id: string;
		try {
			({ _id: id } = await openSession(locals.user as any));
		} catch (err) {
			if (err instanceof RogError) return fail(400, { error: err.message });
			throw err;
		}
		throw redirect(303, `/parts/receiving/${id}`);
	}
};
