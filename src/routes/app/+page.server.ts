import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

// Hub PRD 15 R1: the phone app opens on Stock.
export const load: PageServerLoad = async () => {
	redirect(307, '/app/stock');
};
