/**
 * GET /api/hub/sessions?active=1 | ?task=<id> | ?limit=50&before=<iso>
 *   → { sessions, runner: { lastSeenAt, id, silent }, spawnEnabled, canSpawn }
 * `startPackage` is left out of lists; GET /api/hub/sessions/[id] has it.
 */
import { json } from '@sveltejs/kit';
import { hasPermission, requirePermission } from '$lib/server/permissions';
import { listSessions } from '$lib/server/hub/sessions';
import { getHubSettings, runnerStatusOf } from '$lib/server/hub/settings';
import { checkRunnerAlert } from '$lib/server/hub/alert';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) return json({ message: 'Unauthorized', error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'kanban:read');
	const active = ['1', 'true'].includes(url.searchParams.get('active') ?? '');
	const taskId = url.searchParams.get('task');
	const limitRaw = Number(url.searchParams.get('limit'));
	const beforeRaw = url.searchParams.get('before');
	const sessions = await listSessions({
		active,
		taskId,
		limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : taskId ? 20 : active ? 200 : 50,
		before: beforeRaw ? new Date(beforeRaw) : null
	});
	await checkRunnerAlert();
	const settings = await getHubSettings();
	return json({
		sessions,
		runner: runnerStatusOf(settings),
		spawnEnabled: settings.spawnEnabled,
		canSpawn: hasPermission(locals.user, 'agent:run')
	});
};
