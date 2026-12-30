// Hub PRD 20: photograph delivery paperwork on the phone, into a ROG receiving session (PR #171).
import { fail } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db';
import { openSession, RogError } from '$lib/server/services/rog';
import { captureDeps, phoneRogCtx, readerAvailable } from '$lib/server/receive/deps';
import { parseCapture, savePhoneCapture } from '$lib/server/receive/capture';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	// The permission the session page asks for to add a PO or a document.
	requirePermission(locals.user, 'inventory:write');
	const ctx = phoneRogCtx();
	await connectDB();

	const sessions = await ctx.Session.find({ status: 'open' })
		.select('sessionNumber openedAt openedBy').sort({ openedAt: -1 }).limit(20).lean() as any[];
	const ids = sessions.map((s) => String(s._id));
	const [pos, suppliers] = await Promise.all([
		ctx.Po.find({ rogSessionIds: { $in: ids } }).select('rogSessionIds poNumber supplierName').sort({ createdAt: 1 }).lean() as Promise<any[]>,
		ctx.Supplier.find({}).select('name').sort({ name: 1 }).limit(200).lean() as Promise<any[]>
	]);

	return {
		test: ctx.test,
		base: ctx.base,
		reader: readerAvailable(),
		sessions: JSON.parse(JSON.stringify(sessions.map((s) => ({
			id: String(s._id),
			sessionNumber: s.sessionNumber,
			openedBy: s.openedBy?.username ?? '',
			openedAt: s.openedAt ?? null,
			pos: pos.filter((p) => (p.rogSessionIds ?? []).includes(String(s._id)))
				.map((p) => ({ id: String(p._id), poNumber: p.poNumber, supplierName: p.supplierName ?? '' }))
		})))),
		suppliers: suppliers.map((s) => String(s.name))
	};
};

export const actions: Actions = {
	start: async ({ locals }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = phoneRogCtx();
		try {
			const session = await openSession(ctx, locals.user as any);
			return { started: session._id };
		} catch (err) {
			if (err instanceof RogError) return fail(400, { error: err.message });
			throw err;
		}
	},

	save: async ({ request, locals }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = phoneRogCtx();
		const form = await request.formData();
		try {
			const input = parseCapture(ctx.test, form.get('sessionId'), form.get('photos'), {
				mode: form.get('mode'), poId: form.get('poId'), poNumber: form.get('poNumber'), supplierName: form.get('supplierName')
			});
			if (input.target.mode === 'read' && !readerAvailable()) return fail(400, { error: 'Reading is not set up on this server. Enter the PO number.' });
			const result = await savePhoneCapture(captureDeps(ctx), input, { _id: String(locals.user!._id), username: locals.user!.username });
			return { saved: true, message: result.message, poId: result.poId, sessionId: input.sessionId };
		} catch (err) {
			if (err instanceof RogError) return fail(400, { error: err.message });
			throw err;
		}
	}
};

// Reading the paperwork is a model call of about half a minute, twice when the photo was not upright.
export const config = { maxDuration: 180 };
