/** Robot Arm — Animate (ARM-06): the move-set editor (keyframes + the pose editor for the selected one). The picked Robot Arm Set's move set, poses and arm (Step 6). */
import { error, fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { deriveArmHolder } from '$lib/server/robot-arm-lock';
import { duplicatePose, getMoveSet, listPoses, playMoveSet, playbackActive, readArm, saveToPi, solenoidStatus, updateMoveSet, updatePose } from '$lib/server/robot-arm-animation';
import { friendlyName, stepCountLabel, type Keyframe } from '$lib/robot-arm/animation';
import { failFrom, field, sharedAnimateActions, who } from '$lib/server/robot-arm-animate-actions';
import { armClientFor } from '$lib/server/robot-arm-client';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import { activeVerifiedRun, listPoseCalibrations } from '$lib/server/robot-arm-verified';
import { homeStepsByCamera } from '$lib/server/robot-arm-vision';
import { servoRegisterStates } from '$lib/robot-arm/arrival';
import type { Actions, PageServerLoad } from './$types';

/** GET /servos/state → {p, d, i} for servos 1..6 (null where a servo is missing); null when unread. */
function servoGains(raw: unknown): ({ p: number | null; d: number | null; i: number | null } | null)[] | null {
	const list = servoRegisterStates(raw);
	if (!list) return null;
	return [1, 2, 3, 4, 5, 6].map((id) => {
		const s = list.find((x) => x.id === id);
		return s ? { p: s.p, d: s.d, i: s.i } : null;
	});
}

export const load: PageServerLoad = async ({ locals, params, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	const set = await selectedRobotArmSet(cookies);
	const armOfSet = armClientFor(set);
	const [moveSet, poses, active, holder, poseCalibrations, verifiedRun, solenoids] = await Promise.all([
		// Another Set's move set is "not found" here: it never plays on this arm.
		getMoveSet(params.id, set),
		listPoses(set),
		playbackActive(null, armOfSet).catch(() => null),
		deriveArmHolder(set).catch(() => null),
		listPoseCalibrations({ set }).catch(() => []),
		activeVerifiedRun(set).catch(() => null),
		// GPIO status never touches the servo bus, so it is read even mid-play.
		solenoidStatus(set)
	]);
	if (!moveSet) error(404, 'Move set not found');
	const homeSteps = await homeStepsByCamera(set).catch(() => ({}));
	// Never read the servo bus while a session owns it.
	const arm = active ? null : await readArm(set).catch(() => null);
	// Step PID (2026-11-19): each servo's gains now, shown as the placeholder of a blank box.
	const normalGains = active || !arm ? null : servoGains((await armOfSet.readServoRegisters()).raw);
	return {
		normalGains,
		moveSet: JSON.parse(JSON.stringify(moveSet)),
		poses: JSON.parse(JSON.stringify(poses)),
		armNow: arm ? JSON.parse(JSON.stringify({ positions: arm.positions, temps: arm.temps, torqueOn: arm.torqueOn })) : null,
		active,
		holder: JSON.parse(JSON.stringify(holder ?? null)),
		poseCalibrations: JSON.parse(JSON.stringify(poseCalibrations)),
		verifiedRun: JSON.parse(JSON.stringify(verifiedRun ?? null)),
		solenoids: JSON.parse(JSON.stringify(solenoids)),
		homeSteps
	};
};

export const actions: Actions = {
	...sharedAnimateActions,

	save: async ({ request, locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		let keyframes: unknown;
		try {
			keyframes = JSON.parse(field(d, 'keyframes') ?? '[]');
		} catch {
			return fail(400, { error: 'Keyframes could not be read.' });
		}
		try {
			const m = await updateMoveSet(who(locals), params.id, { name: field(d, 'name'), notes: field(d, 'notes'), keyframes }, await selectedRobotArmSet(cookies));
			return { success: `"${m.name}" saved with ${stepCountLabel(m.keyframes)}.` };
		} catch (err) {
			return failFrom(err);
		}
	},

	// The arm MOVES.
	play: async ({ locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		try {
			return { play: await playMoveSet(who(locals), params.id, await selectedRobotArmSet(cookies)) };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Rename a step's pose from this page (2026-11-05). The pose is shared: the new name shows wherever it is used.
	renamePose: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		const id = field(d, 'id');
		if (!id) return fail(400, { error: 'Pose id missing.' });
		try {
			const p = await updatePose(who(locals), id, { name: field(d, 'name'), notes: field(d, 'notes') }, await selectedRobotArmSet(cookies));
			return { success: `Renamed to "${p.name}".` };
		} catch (err) {
			return failFrom(err);
		}
	},

	/**
	 * Duplicate Pose (2026-11-05): a new pose with the step's values, and a new
	 * step for it right after the clicked one (same move-in, easing, hold),
	 * SAVED into the move set in the same request — a duplicate must exist for
	 * real, never as an unsaved step a reload can drop. The page posts its
	 * current steps, so any other unsaved edits are saved with it.
	 */
	duplicatePose: async ({ request, locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		let keyframes: Keyframe[];
		try {
			keyframes = JSON.parse(field(d, 'keyframes') ?? '[]');
		} catch {
			return fail(400, { error: 'Keyframes could not be read.' });
		}
		const step = Number(field(d, 'step'));
		const src = Array.isArray(keyframes) && Number.isInteger(step) ? keyframes[step] : undefined;
		if (!src || src.fire || !src.poseId) return fail(400, { error: 'That step has no pose to duplicate.' });
		try {
			const set = await selectedRobotArmSet(cookies);
			const p = await duplicatePose(who(locals), src.poseId, set);
			const copy: Keyframe = { poseId: p._id, holdS: src.holdS, durationS: src.durationS, easing: src.easing, ...(src.offsets ? { offsets: [...src.offsets] } : {}) };
			const m = await updateMoveSet(who(locals), params.id, {
				name: field(d, 'name'),
				notes: field(d, 'notes'),
				keyframes: [...keyframes.slice(0, step + 1), copy, ...keyframes.slice(step + 1)]
			}, set);
			return { success: `Duplicated as "${friendlyName(p.name)}" and saved: "${m.name}" has ${stepCountLabel(m.keyframes)}.`, duplicatedStep: step + 1 };
		} catch (err) {
			return failFrom(err);
		}
	},

	saveToPi: async ({ request, locals, params, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		try {
			const r = await saveToPi(who(locals), 'move_set', params.id, field(d, 'recordingName'), await selectedRobotArmSet(cookies));
			return { success: `Saved on the Pi as "${r.name}" (${r.frames} frames, ${r.durationS} s). Replay it from the Control tab.` };
		} catch (err) {
			return failFrom(err);
		}
	}
};
