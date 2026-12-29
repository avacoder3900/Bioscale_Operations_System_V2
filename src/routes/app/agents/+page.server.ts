// Hub PRD 15 R22–R24: agent sessions on the phone. Stop goes through the existing /api/hub route.
import { requirePermission } from '$lib/server/permissions';
import { listSessions } from '$lib/server/hub/sessions';
import { getHubSettings, runnerStatusOf } from '$lib/server/hub/settings';
import { isLive } from '$lib/server/hub/state';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'kanban:read');

	const [live, recent, settings] = await Promise.all([
		listSessions({ active: true, limit: 200 }),
		listSessions({ limit: 40 }),
		getHubSettings()
	]);

	return {
		live: JSON.parse(JSON.stringify(live)),
		ended: JSON.parse(JSON.stringify(recent.filter((s) => !isLive(s.status)).slice(0, 20))),
		runner: runnerStatusOf(settings),
		spawnEnabled: settings.spawnEnabled
	};
};
