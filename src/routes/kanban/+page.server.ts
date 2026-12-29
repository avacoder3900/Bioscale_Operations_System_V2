/** PRD 05 R8 — the Board is retired. /kanban → /list (query string dropped). */
import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	redirect(308, '/list');
};
