/**
 * TASK-298 — the kanban opens on Active Tasks. The Board (the Tier 2 column
 * view that used to live here) moved to /kanban/board; every existing link and
 * bookmark to /kanban lands on each person's assigned work instead.
 */
import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ url }) => {
	redirect(302, `/kanban/people${url.search}`);
};
