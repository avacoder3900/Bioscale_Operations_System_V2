/** Morning review, desktop view (hub PRD 18 §6, PRD 30 R16). Reviewers only (hub_settings.reviewers); anyone else gets 404. */
import { loadMorning } from '$lib/server/synthesis/page';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => loadMorning(locals, url.searchParams.get('day'));
