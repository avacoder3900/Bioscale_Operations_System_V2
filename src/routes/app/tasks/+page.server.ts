// Hub PRD 15 R18–R21: my list on the phone. Writes go through the existing /api/list routes.
import { hasPermission, requirePermission } from '$lib/server/permissions';
import { loadPersonList } from '$lib/server/list/service';
import { getHubSettings } from '$lib/server/hub/settings';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'kanban:read');

	const [items, settings] = await Promise.all([
		loadPersonList(String(locals.user!._id), { includeDoneToday: true }),
		getHubSettings()
	]);

	return {
		items: items.map((i) => ({
			id: i.id,
			trackingNumber: i.trackingNumber,
			title: i.title,
			listStatus: i.listStatus,
			dueDate: i.dueDate,
			waitingOn: i.waitingOn,
			activeSession: i.activeSession,
			// Hub PRD 24 R27: the goal this task serves, for the muted line.
			goalTitle: i.goal?.title ?? null
		})),
		canWrite: hasPermission(locals.user, 'kanban:write'),
		canSpawn: settings.spawnEnabled && hasPermission(locals.user, 'agent:run')
	};
};
