import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { connectDB, KanbanTemplate } from '$lib/server/db';
import type { RequestHandler } from './$types';

/** Workflow templates, read-only (hub PRD 05 §6.3: kanban_set_template is removed). */
export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	await connectDB();
	const filter: any = url.searchParams.get('includeInactive') === '1' ? {} : { active: true };
	const templates = await KanbanTemplate.find(filter).sort({ name: 1 }).lean();
	return json({ success: true, data: { templates: JSON.parse(JSON.stringify(templates)) } });
};
