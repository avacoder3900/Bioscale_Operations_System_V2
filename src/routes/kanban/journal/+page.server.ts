/** Hub PRD 05 R8 — the Journal moved to /list/voice/journal (query string dropped). */
import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	redirect(308, '/list/voice/journal');
};
