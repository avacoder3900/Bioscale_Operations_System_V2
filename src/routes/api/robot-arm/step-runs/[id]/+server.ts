/**
 * GET /api/robot-arm/step-runs/:id — one Step Program run (STEP-PROGRAM-1 §10).
 * Session auth (manufacturing:read). The Run tab's Step Program panel polls it
 * every second while a run is active. → { run: StepRunView } | 404.
 */
import { json } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db/connection';
import { getStepRun, StepProgramError } from '$lib/server/step-program/service';
import { floorStepRun } from '$lib/server/floor/page-gate';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'manufacturing:read');
	try {
		// On the floor (FLOOR_OWNS_RUNS=1): a run the floor made is read from the floor, with or without the internet.
		const local = await floorStepRun(params.id);
		if (local) return json({ run: JSON.parse(JSON.stringify(local)) });
		await connectDB();
		const run = await getStepRun(params.id);
		if (!run) return json({ error: 'Step Run Not Found' }, { status: 404 });
		return json({ run: JSON.parse(JSON.stringify(run)) });
	} catch (err) {
		if (err instanceof StepProgramError) return json({ error: err.message }, { status: err.status });
		console.error('[step-runs]', err);
		return json({ error: err instanceof Error ? err.message : 'Unexpected error.' }, { status: 500 });
	}
};
