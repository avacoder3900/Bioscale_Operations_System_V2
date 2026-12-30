/**
 * Robot Arm — Clean-up tab: pick a Pi recording and split it into steps.
 *
 * The split is the only automatic part of clean-up; everything after it is
 * the operator's, on ./[id]. Drafts live in Mongo, so this list works with
 * the Pi offline (only "new clean-up" needs the Pi, to read the recording).
 *
 * Per Robot Arm Set (2026-12-11): the picked Set's Pi and drafts.
 */
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { CleanupError, archiveCleanup, createCleanup, listCleanups } from '$lib/server/robot-arm-cleanup';
import { listRecordingChoices } from '$lib/server/robot-arm-overlay';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import { DEFAULT_PAUSE_S } from '$lib/robot-arm/recording-steps';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');

	// Recordings come labelled by what made them (teleop, Teach's Save To Pi, a
	// clean-up, an overlay), newest first; the page lists the teleop ones first.
	const set = await selectedRobotArmSet(cookies);
	const [recordings, cleanups] = await Promise.all([listRecordingChoices(set), listCleanups(set)]);
	return {
		recordings: recordings.recordings,
		recordingsError: recordings.error,
		cleanups,
		defaults: { thresholdSteps: 10, pauseS: DEFAULT_PAUSE_S }
	};
};

export const actions: Actions = {
	create: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		let id: string;
		try {
			id = await createCleanup(locals.user, {
				sourceName: data.get('sourceName')?.toString() ?? '',
				thresholdSteps: data.get('thresholdSteps')?.toString() ?? '',
				pauseS: data.get('pauseS')?.toString() ?? '',
				smooth: data.get('smooth')?.toString() === 'on',
				set: await selectedRobotArmSet(cookies)
			});
		} catch (err) {
			if (err instanceof CleanupError) return fail(err.status, { error: err.message });
			throw err;
		}
		redirect(303, `/manufacturing/cart-mfg/robot-arm/maintenance/cleanup/${id}`);
	},

	archive: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		try {
			await archiveCleanup(locals.user, data.get('id')?.toString() ?? '', await selectedRobotArmSet(cookies));
		} catch (err) {
			if (err instanceof CleanupError) return fail(err.status, { error: err.message });
			throw err;
		}
		return { success: 'Clean-up removed from the list. The recordings on the Pi are untouched.' };
	}
};
