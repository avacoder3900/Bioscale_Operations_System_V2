/**
 * The morning review's page data (hub PRD 18 §6, PRD 30 R14 to R16), shared by the
 * desktop page (/list/morning) and the phone app's screen (/app/review): the
 * same review for the same people. Only a reviewer (hub_settings.reviewers)
 * gets it; anyone else gets 404, admin or not.
 */
import { error, redirect } from '@sveltejs/kit';
import { isReviewer } from './reviewers';
import { talkState } from './review-session';
import { reviewView } from './review-voice';
import { getMorning, listDays, reviewContext } from './service';

export async function loadMorning(locals: App.Locals, day: string | null) {
	if (!locals.user) redirect(302, '/login');
	if (!(await isReviewer(locals.user))) error(404, 'Not Found');
	const synthesis = await getMorning(day);
	const [context, review, days, talk] = await Promise.all([synthesis ? reviewContext(synthesis) : null, synthesis ? reviewView(synthesis) : null, listDays(), synthesis ? talkState(synthesis.id, locals.user) : null]);
	return JSON.parse(JSON.stringify({ synthesis, context, review, days, talk }));
}
