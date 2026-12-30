/**
 * What the phone app's tab bar needs to know about the viewer (hub PRD 30 R15):
 * whether they review the morning draft, and whether one is waiting (the dot).
 * Soft: a failed read shows no Review tab; it never breaks the app.
 */
import { connectDB, DailySynthesis } from '$lib/server/db';
import { isReviewer } from '$lib/server/synthesis/reviewers';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => {
	try {
		if (!locals.user || !(await isReviewer(locals.user))) return { reviewer: false, reviewWaiting: false };
		await connectDB();
		return { reviewer: true, reviewWaiting: !!(await DailySynthesis.exists({ status: 'draft' })) };
	} catch (e) {
		console.error('[app] reviewer check failed', (e as Error)?.message);
		return { reviewer: false, reviewWaiting: false };
	}
};
