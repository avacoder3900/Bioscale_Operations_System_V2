/** What the list tab bar needs to know about the viewer (hub PRD 24 R26). No database read. */
import { isListManager } from '$lib/server/list/http';
import { isReviewer } from '$lib/server/synthesis/reviewers';
import type { LayoutServerLoad } from './$types';

// `reviewer` (hub PRD 30 R14): only the named reviewers see the Morning tab. One settings read; soft.
export const load: LayoutServerLoad = async ({ locals }) => ({ listManager: isListManager(locals.user), reviewer: await isReviewer(locals.user).catch(() => false) });
