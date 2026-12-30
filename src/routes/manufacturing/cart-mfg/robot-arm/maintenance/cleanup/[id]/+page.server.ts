/**
 * Robot Arm — one recording clean-up (the step editor).
 *
 * The editor keeps the draft in the browser and sends the whole thing on
 * Save, so every action here is small. Nothing reads the serial bus on load:
 * the arm is only touched when the operator presses an arm button.
 *
 * Per Robot Arm Set (2026-12-11): only a draft of the picked Set opens here,
 * and its arm buttons and Save To Pi go to that Set's Pi.
 */
import { error, fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import {
	CleanupError,
	MAX_MOVE_STEPS,
	getCleanup,
	moveArm,
	readArm,
	resplitCleanup,
	saveCleanup,
	saveToPi,
	sendToAnimate
} from '$lib/server/robot-arm-cleanup';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	const cleanup = await getCleanup(params.id, await selectedRobotArmSet(cookies));
	if (!cleanup) error(404, 'Clean-up not found');
	return { cleanup, maxMoveSteps: MAX_MOVE_STEPS };
};

function failed(err: unknown) {
	if (err instanceof CleanupError) return fail(err.status, { error: err.message });
	throw err;
}

export const actions: Actions = {
	save: async ({ request, locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		try {
			const draft = await saveCleanup(locals.user, params.id, data.get('payload')?.toString() ?? '', await selectedRobotArmSet(cookies));
			return { saved: true, steps: draft.steps.length };
		} catch (err) {
			return failed(err);
		}
	},

	resplit: async ({ request, locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		try {
			const steps = await resplitCleanup(locals.user, params.id, {
				thresholdSteps: data.get('thresholdSteps')?.toString() ?? '',
				pauseS: data.get('pauseS')?.toString() ?? ''
			}, await selectedRobotArmSet(cookies));
			return { resplit: true, steps };
		} catch (err) {
			return failed(err);
		}
	},

	readArm: async ({ locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:read');
		try {
			const { positions } = await readArm(await selectedRobotArmSet(cookies));
			return { arm: positions };
		} catch (err) {
			return failed(err);
		}
	},

	moveArm: async ({ request, locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		let targets: Record<string, number>;
		try {
			targets = JSON.parse(data.get('targets')?.toString() ?? '{}');
		} catch {
			return fail(400, { error: 'Bad targets.' });
		}
		try {
			const moved = await moveArm(locals.user, params.id, data.get('label')?.toString() ?? '', targets, await selectedRobotArmSet(cookies));
			return { moved };
		} catch (err) {
			return failed(err);
		}
	},

	saveToPi: async ({ request, locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		try {
			const set = await selectedRobotArmSet(cookies);
			// Save the editor's current state first, so the Pi gets what is on screen.
			const payload = data.get('payload')?.toString();
			if (payload) await saveCleanup(locals.user, params.id, payload, set);
			const savedAs = await saveToPi(locals.user, params.id, data.get('name')?.toString() ?? '', {
				replace: data.get('replace')?.toString() === 'on',
				set
			});
			return { saved: true, savedAs };
		} catch (err) {
			return failed(err);
		}
	},

	// Poses + a move set in the Animate tab from the steps on screen. Does not touch the arm.
	toAnimate: async ({ request, locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		try {
			const set = await selectedRobotArmSet(cookies);
			const payload = data.get('payload')?.toString();
			if (payload) await saveCleanup(locals.user, params.id, payload, set);
			const animate = await sendToAnimate(locals.user, params.id, {
				name: data.get('name')?.toString() ?? '',
				easing: data.get('easing')?.toString() ?? '',
				set
			});
			return { saved: true, animate };
		} catch (err) {
			return failed(err);
		}
	}
};
