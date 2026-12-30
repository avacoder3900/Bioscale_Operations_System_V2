// Hub PRD 15 R12–R14: scan the label on a unit and send it to servicing.
import { fail } from '@sveltejs/kit';
import { hasPermission, requirePermission } from '$lib/server/permissions';
import { connectDB, Spu } from '$lib/server/db';
import { normalizeSpuStatus } from '$lib/server/spu-status';
import { openServiceRecord, SpuServiceError } from '$lib/server/services/spu-service';
import type { Actions, PageServerLoad } from './$types';

/** A label payload is a UUID and a UDI is shorter still; anything longer is not a unit's code. */
const MAX_CODE_LENGTH = 200;
const FIELDS = 'udi status serviceRecords';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The unit a scanned or typed code belongs to. The QR sticker on a unit carries
 * the value bound to it at /spu/mfg/barcodes (Spu.barcode); a typed code is the
 * UDI, or just its last number. First the same match the desktop servicing
 * board's scan makes, then the forgiving ones for typing on a phone.
 */
async function findUnit(code: string): Promise<any | null> {
	const exact = await Spu.findOne({ $or: [{ barcode: code }, { udi: code }, { _id: code }] }).select(FIELDS).lean();
	if (exact) return exact;

	const same = new RegExp(`^${escapeRegex(code)}$`, 'i');
	const anyCase = await Spu.find({ $or: [{ barcode: same }, { udi: same }] }).select(FIELDS).limit(2).lean();
	if (anyCase.length === 1) return anyCase[0];

	// "244" for BT-M01-0000-0244, only when exactly one unit ends that way.
	if (/^\d{1,6}$/.test(code)) {
		const tail = new RegExp(`-0*${Number(code)}$`);
		const byNumber = await Spu.find({ udi: tail }).select(FIELDS).limit(2).lean();
		if (byNumber.length === 1) return byNumber[0];
	}
	return null;
}

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'spu:read');
	return { canService: hasPermission(locals.user, 'spu:write') };
};

export const actions: Actions = {
	lookup: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:read');
		const code = ((await request.formData()).get('code')?.toString() ?? '').trim();
		if (!code) return fail(400, { error: 'Nothing Scanned' });
		if (code.length > MAX_CODE_LENGTH) return fail(400, { error: 'That Is Not An SPU Label' });

		await connectDB();
		const spu = await findUnit(code);
		if (!spu) return fail(404, { error: `No SPU Matches "${code}"` });

		const udi = spu.udi ?? '';
		const status = normalizeSpuStatus(spu.status);
		if ((spu.serviceRecords ?? []).some((r: any) => r.status === 'open')) {
			return fail(400, { error: `${udi} already has an open service record` });
		}
		if (status === 'retired') return fail(400, { error: `${udi} is retired` });

		return { spu: { id: String(spu._id), udi, status } };
	},

	service: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();
		const form = await request.formData();
		const spuId = form.get('spuId')?.toString() ?? '';
		if (!spuId) return fail(400, { error: 'No SPU Scanned' });
		try {
			// The same function the desktop unit page's openService action calls; it writes the AuditLog.
			await openServiceRecord(
				spuId,
				{ issue: form.get('issue')?.toString(), initialTestPlan: form.get('initialTestPlan')?.toString() },
				{ _id: locals.user!._id, username: locals.user!.username }
			);
		} catch (e) {
			if (e instanceof SpuServiceError) return fail(e.status, { error: e.message });
			throw e;
		}
		return { success: true };
	}
};
