/** Morning review (hub PRD 18 §6): the nightly draft for one day. Managers only (list:manage or admin). */
import { error, redirect } from '@sveltejs/kit';
import { isListManager } from '$lib/server/list/http';
import { getMorning, listDays, reviewContext } from '$lib/server/synthesis/service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	if (!isListManager(locals.user)) error(403, 'Only a manager can review the morning draft.');
	const synthesis = await getMorning(url.searchParams.get('day'));
	const [context, days] = await Promise.all([synthesis ? reviewContext(synthesis) : null, listDays()]);
	return JSON.parse(JSON.stringify({ synthesis, context, days }));
};
