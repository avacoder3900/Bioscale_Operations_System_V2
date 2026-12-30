/** The personal growth page moved to /growth (hub PRD 24 R2); "goals" now means work goals. */
import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ params, url }) => {
	redirect(308, `/list/person/${encodeURIComponent(params.userId)}/growth${url.search}`);
};
