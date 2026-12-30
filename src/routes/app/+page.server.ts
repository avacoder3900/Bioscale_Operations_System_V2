import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

// The phone app opens on Tasks (first tab).
export const load: PageServerLoad = async () => {
	redirect(307, '/app/tasks');
};
