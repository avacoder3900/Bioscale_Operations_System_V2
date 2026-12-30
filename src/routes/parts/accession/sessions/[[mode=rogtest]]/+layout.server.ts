import { redirect } from '@sveltejs/kit';
import { ROG_LIVE_ENABLED } from '$lib/server/services/rog';
import type { LayoutServerLoad } from './$types';

/**
 * ROG sessions ship as "ROG Test" only: a page address without /test goes to
 * its test twin. Writes are refused separately, in rogCtx().
 */
export const load: LayoutServerLoad = async ({ params, url }) => {
	if (params.mode !== 'test' && !ROG_LIVE_ENABLED) {
		const rest = url.pathname.replace(/^\/parts\/accession\/sessions/, '');
		throw redirect(307, `/parts/accession/sessions/test${rest}${url.search}`);
	}
	return { liveEnabled: ROG_LIVE_ENABLED };
};
