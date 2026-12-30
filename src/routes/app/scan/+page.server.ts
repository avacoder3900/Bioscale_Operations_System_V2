// The phone as a barcode scanner for the computer the same person is logged in on.
import { requirePermission } from '$lib/server/permissions';
import { currentListener } from '$lib/server/services/phone-scan';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'bims');
	return { listener: await currentListener(String(locals.user!._id)) };
};
