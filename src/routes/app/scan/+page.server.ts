// The phone as a barcode scanner for the computer the same person is logged in on.
import { requirePermission } from '$lib/server/permissions';
import { cleanTabId, currentListener } from '$lib/server/services/phone-scan';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	requirePermission(locals.user, 'bims');
	// ?pair=<tab id>: the phone's own camera opened a computer's Pair Phone QR code.
	return { listener: await currentListener(String(locals.user!._id)), pair: cleanTabId(url.searchParams.get('pair')) };
};
