/** Hub PRD 05 R8 — the EOD check-in moved to /list/voice/checkin (query string dropped). */
import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	redirect(308, '/list/voice/checkin');
};
