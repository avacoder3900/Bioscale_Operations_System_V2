/**
 * Teach ▸ Step Programs (STEP-PROGRAM-1 §10): the list of compiled programs and
 * the New Step Program form (compileStepProgram). ?archived=1 lists archived too.
 */
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db/connection';
import { OpentronsRobot } from '$lib/server/db/models';
import { getSettings } from '$lib/server/arm-wax-fill';
import { compileStepProgram, listStepPrograms, type StepProgramSummary } from '$lib/server/step-program/service';
import { parseCompileForm } from '$lib/components/step-program/forms';
import { NOT_AVAILABLE, isNotImplemented, spFail, spWriter, toJson } from './step-program-route.server';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	await connectDB();
	const includeArchived = url.searchParams.get('archived') === '1';

	const [robots, settings] = await Promise.all([
		OpentronsRobot.find({ isActive: { $ne: false } }).select('_id name').sort({ name: 1 }).lean(),
		getSettings().catch(() => null)
	]);

	let programs: StepProgramSummary[] = [];
	let error: string | null = null;
	try {
		programs = await listStepPrograms(undefined, includeArchived);
	} catch (err) {
		error = isNotImplemented(err) ? NOT_AVAILABLE : err instanceof Error ? err.message : String(err);
		if (!isNotImplemented(err)) console.error('[step-programs] list', err);
	}

	return {
		programs: toJson(programs),
		listError: error,
		includeArchived,
		robots: (robots as { _id: unknown; name?: string }[]).map((r) => ({ _id: String(r._id), name: r.name ?? String(r._id) })),
		defaultRobotId: settings?.robotId ?? null,
		defaultChainGrab: settings?.chainGrab ?? true
	};
};

export const actions: Actions = {
	compile: async (ev) => {
		const { field, user } = await spWriter(ev);
		const parsed = parseCompileForm(field);
		if (!parsed.ok) return fail(400, { error: parsed.error });
		let id: string;
		try {
			const detail = await compileStepProgram(user, parsed.value);
			id = detail._id;
		} catch (err) {
			return spFail(err);
		}
		redirect(303, `/manufacturing/cart-mfg/robot-arm/teach/step-programs/${encodeURIComponent(id)}`);
	}
};
