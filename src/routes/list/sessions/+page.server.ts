import { hasPermission, isAdmin, requirePermission } from '$lib/server/permissions';
import { listSessions } from '$lib/server/hub/sessions';
import { getHubSettings, runnerStatusOf } from '$lib/server/hub/settings';
import { checkRunnerAlert } from '$lib/server/hub/alert';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'kanban:read');
	const sessions = await listSessions({ limit: 200 }); // also runs the lazy expiry checks
	await checkRunnerAlert();
	const settings = await getHubSettings();
	return {
		sessions,
		spawnEnabled: settings.spawnEnabled,
		runner: runnerStatusOf(settings),
		canSpawn: hasPermission(locals.user, 'agent:run'),
		isAdmin: isAdmin(locals.user),
		userId: locals.user ? String(locals.user._id) : null
	};
};
