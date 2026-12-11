/**
 * Robot Arm — Animate (ARM-06): the pose editor (live sliders), the control
 * arm, and the library of poses, move sets and sequences. The editors live
 * under ./moveset/[id] and ./sequence/[id]. Every arm-moving action confirms
 * in the browser first; the server refuses while a session owns the arm.
 * Pose / playback / torque actions are shared with the move-set editor
 * ($lib/server/robot-arm-animate-actions).
 *
 * Robot Arm Sets (Step 6, 2026-12-10): the library, the arm and the lease
 * are the picked Set's (the `bims_arm_set` cookie, as on the Run page). With
 * more than one Set, a move set can be imported from another Set as an
 * independent copy (importMoveSet); it is never played on import.
 */
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { deriveArmHolder } from '$lib/server/robot-arm-lock';
import {
	createMoveSet,
	createSequence,
	deleteArchivedPoses,
	duplicateMoveSet,
	duplicatePose,
	duplicateSequence,
	listMoveSets,
	listPoses,
	listSequences,
	playMoveSet,
	playSequence,
	playbackActive,
	readArm,
	renameMoveSet,
	renameSequence,
	savePoseFromLeader,
	setMoveSetArchivedWithPoses,
	setPoseArchived,
	setPosesArchived,
	setSequenceArchived,
	solenoidStatus,
	startLeaderPosing,
	stopLeaderPosing,
	updatePose,
	type PoseBulkResult
} from '$lib/server/robot-arm-animation';
import type { MoveSetArchiveResult } from '$lib/server/robot-arm-animation';
import { failFrom, field, sharedAnimateActions, who } from '$lib/server/robot-arm-animate-actions';
import { armClientFor } from '$lib/server/robot-arm-client';
import { listRobotArmSets, selectedRobotArmSet } from '$lib/server/robot-arm-set';
import { importChoices, importMoveSet } from '$lib/server/robot-arm-teach-import';
import { conveyorActions, loadConveyor } from '$lib/server/robot-arm-conveyor';
import { getSettings as waxFillSettings } from '$lib/server/arm-wax-fill';
import { activeVerifiedRun, listPoseCalibrations } from '$lib/server/robot-arm-verified';
import { homeStepsByCamera } from '$lib/server/robot-arm-vision';
import { bulkPoseMessage, friendlyName } from '$lib/robot-arm/animation';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');

	const [set, sets] = await Promise.all([selectedRobotArmSet(cookies), listRobotArmSets()]);
	// The Pi's servo driver is not thread-safe and a running session owns the
	// bus, so the follower is only read when nothing is running.
	const active = await playbackActive(null, armClientFor(set)).catch(() => null);
	const [poses, moveSets, sequences, arm, holder, poseCalibrations, verifiedRun, solenoids, conveyor, importFrom] = await Promise.all([
		listPoses(set).catch(() => null),
		listMoveSets(set).catch(() => null),
		listSequences(set).catch(() => null),
		active
			? Promise.resolve({ error: active.kind === 'teleop' ? 'not read while the follower is following the control arm' : `not read while a ${active.kind} session is running` })
			: readArm(set).catch((e) => ({ error: (e as Error).message })),
		deriveArmHolder(set).catch(() => null),
		// ARM-09: every pose's active camera reference (no pictures) and a verified run still in progress (page reload resumes it).
		listPoseCalibrations({ set }).catch(() => []),
		activeVerifiedRun(set).catch(() => null),
		// The trapdoor solenoids (GPIO, not the servo bus — fine to read mid-play).
		solenoidStatus(set),
		// The conveyor belt (GPIO 22), shown under the solenoids.
		loadConveyor(set),
		// Import From Another Set: empty with one Set, so the button is not shown.
		importChoices(set, sets).catch(() => [])
	]);
	// Home per camera (Vision tab calibration): the pose editor's default reference marker.
	const homeSteps = await homeStepsByCamera(set).catch(() => ({}));
	// The wax-fill run's chosen grab / withdraw / fail animations: the library marks what they use.
	const wax = await waxFillSettings(set).catch(() => null);

	return {
		poses: JSON.parse(JSON.stringify(poses ?? [])),
		moveSets: JSON.parse(JSON.stringify(moveSets ?? [])),
		sequences: JSON.parse(JSON.stringify(sequences ?? [])),
		libraryError: poses && moveSets && sequences ? null : 'Could not read the animation library.',
		armNow: 'error' in arm ? null : JSON.parse(JSON.stringify({ positions: arm.positions, temps: arm.temps, torqueOn: arm.torqueOn })),
		armNowError: 'error' in arm ? arm.error : null,
		active,
		holder: JSON.parse(JSON.stringify(holder ?? null)),
		poseCalibrations: JSON.parse(JSON.stringify(poseCalibrations)),
		verifiedRun: JSON.parse(JSON.stringify(verifiedRun ?? null)),
		solenoids: JSON.parse(JSON.stringify(solenoids)),
		conveyor: JSON.parse(JSON.stringify(conveyor)),
		homeSteps,
		importFrom: JSON.parse(JSON.stringify(importFrom)),
		waxFill: wax ? JSON.parse(JSON.stringify({ grab: wax.grabAnimation, withdraw: wax.withdrawAnimation, fail: wax.failAnimation })) : null
	};
};

/** Move set delete (30-day trash) / restore, with the poses that went along and the ones kept. */
function moveSetFlash(r: MoveSetArchiveResult, restore: boolean) {
	const n = (k: number) => `${k} pose${k === 1 ? '' : 's'}`;
	const head = restore ? `Restored "${friendlyName(r.name)}"${r.poses ? ` with ${n(r.poses)}` : ''}.` : `Deleted "${friendlyName(r.name)}"${r.poses ? ` and ${n(r.poses)}` : ''}.`;
	if (!r.kept.length) return { success: head };
	return { warning: `${head} Kept ${n(r.kept.length)} still in use: ${r.kept.map((k) => `"${friendlyName(k.name)}" (${k.usedBy.join(', ')})`).join('; ')}.` };
}

/** Nothing done → an error; some skipped → a warning; else success. */
function bulkFlash(verb: string, r: PoseBulkResult) {
	const message = bulkPoseMessage(verb, r.done.length, r.skipped);
	if (!r.done.length && r.skipped.length) return fail(409, { error: message });
	return r.skipped.length ? { warning: message } : { success: message };
}

export const actions: Actions = {
	...sharedAnimateActions,
	...conveyorActions,

	// The follower tracks the control (leader) arm under torque — quick rough posing.
	poseWithLeader: async ({ locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		try {
			await startLeaderPosing(who(locals), await selectedRobotArmSet(cookies));
			return { success: 'Following the control arm. Move it into a pose, name it and press Save; Done when finished.' };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Stop following (torque straight back on), read the follower, save, follow again.
	saveLeaderPose: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		try {
			const r = await savePoseFromLeader(who(locals), { name: field(d, 'name'), notes: field(d, 'notes'), resume: field(d, 'resume') !== '0' }, await selectedRobotArmSet(cookies));
			return { success: `Pose "${friendlyName(r.pose.name)}" saved.`, warning: r.warning };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Done: the follower keeps holding its last pose (torque on); the control arm stays limp.
	stopLeaderPosing: async ({ locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		try {
			const r = await stopLeaderPosing(who(locals), await selectedRobotArmSet(cookies));
			if (!r.torqueOn) return { warning: `Stopped following, but torque could not be turned back on (${r.error}). The arm may be limp — press Torque on.` };
			return { success: 'Done. The follower is holding its last pose.' };
		} catch (err) {
			return failFrom(err);
		}
	},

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

	archivePose: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		const id = field(d, 'id');
		if (!id) return fail(400, { error: 'Pose id missing.' });
		try {
			await setPoseArchived(who(locals), id, field(d, 'restore') !== '1', await selectedRobotArmSet(cookies));
			return { success: field(d, 'restore') === '1' ? 'Pose Restored.' : 'Pose Archived.' };
		} catch (err) {
			return failFrom(err);
		}
	},

	// The pose library's Select mode: many `id` fields at once.
	archivePoses: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		const restore = field(d, 'restore') === '1';
		try {
			return bulkFlash(restore ? 'Restored' : 'Deleted', await setPosesArchived(who(locals), d.getAll('id'), !restore, await selectedRobotArmSet(cookies)));
		} catch (err) {
			return failFrom(err);
		}
	},

	// For good: archived poses no move set uses. The browser confirms first.
	deletePoses: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		try {
			return bulkFlash('Deleted', await deleteArchivedPoses(who(locals), d.getAll('id'), await selectedRobotArmSet(cookies)));
		} catch (err) {
			return failFrom(err);
		}
	},

	createMoveSet: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		let id: string;
		try {
			id = (await createMoveSet(who(locals), { name: field(d, 'name') }, await selectedRobotArmSet(cookies)))._id;
		} catch (err) {
			return failFrom(err);
		}
		redirect(303, `/manufacturing/cart-mfg/robot-arm/teach/moveset/${id}`);
	},

	createSequence: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		let id: string;
		try {
			id = (await createSequence(who(locals), { name: field(d, 'name') }, await selectedRobotArmSet(cookies)))._id;
		} catch (err) {
			return failFrom(err);
		}
		redirect(303, `/manufacturing/cart-mfg/robot-arm/teach/sequence/${id}`);
	},

	// Duplicate: the copy lands in the library as "<name> Copy"; the page stays on the list.
	// Teach library parity (2026-12-04): poses get Duplicate; move sets and sequences get Rename.
	duplicatePose: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const id = field(await request.formData(), 'id');
		if (!id) return fail(400, { error: 'Pose id missing.' });
		try {
			return { success: `Duplicated as "${friendlyName((await duplicatePose(who(locals), id, await selectedRobotArmSet(cookies))).name)}".` };
		} catch (err) {
			return failFrom(err);
		}
	},

	renameMoveSet: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		const id = field(d, 'id');
		if (!id) return fail(400, { error: 'Move set id missing.' });
		try {
			return { success: `Renamed to "${friendlyName((await renameMoveSet(who(locals), id, field(d, 'name'), await selectedRobotArmSet(cookies))).name)}".` };
		} catch (err) {
			return failFrom(err);
		}
	},

	renameSequence: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		const id = field(d, 'id');
		if (!id) return fail(400, { error: 'Sequence id missing.' });
		try {
			return { success: `Renamed to "${friendlyName((await renameSequence(who(locals), id, field(d, 'name'), await selectedRobotArmSet(cookies))).name)}".` };
		} catch (err) {
			return failFrom(err);
		}
	},

	duplicateMoveSet: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const id = field(await request.formData(), 'id');
		if (!id) return fail(400, { error: 'Move set id missing.' });
		try {
			return { success: `Duplicated as "${friendlyName((await duplicateMoveSet(who(locals), id, await selectedRobotArmSet(cookies))).name)}".` };
		} catch (err) {
			return failFrom(err);
		}
	},

	duplicateSequence: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const id = field(await request.formData(), 'id');
		if (!id) return fail(400, { error: 'Sequence id missing.' });
		try {
			return { success: `Duplicated as "${friendlyName((await duplicateSequence(who(locals), id, await selectedRobotArmSet(cookies))).name)}".` };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Delete = the 30-day R2 trash. `poses=1`: its poses go too (delete: those no other move set
	// uses; restore: those in the trash). The move set's own page posts here too (plain POST).
	archiveMoveSet: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		const id = field(d, 'id');
		if (!id) return fail(400, { error: 'Move set id missing.' });
		try {
			const restore = field(d, 'restore') === '1';
			return moveSetFlash(await setMoveSetArchivedWithPoses(who(locals), id, !restore, field(d, 'poses') === '1', await selectedRobotArmSet(cookies)), restore);
		} catch (err) {
			return failFrom(err);
		}
	},

	// Delete = the 30-day R2 trash; the sequence page posts here too (plain POST).
	archiveSequence: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const d = await request.formData();
		const id = field(d, 'id');
		if (!id) return fail(400, { error: 'Sequence id missing.' });
		try {
			await setSequenceArchived(who(locals), id, field(d, 'restore') !== '1', await selectedRobotArmSet(cookies));
			return { success: field(d, 'restore') === '1' ? 'Sequence restored.' : 'Sequence deleted.' };
		} catch (err) {
			return failFrom(err);
		}
	},

	// A copy of another Set's move set (and its poses) for this Set, to be checked and edited for this arm. Never played here.
	importMoveSet: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		// One menu value: "<setId>:<moveSetId>".
		const [fromSetId, moveSetId] = (field(await request.formData(), 'source') ?? '').split(':');
		try {
			const r = await importMoveSet(who(locals), { fromSetId, moveSetId }, await selectedRobotArmSet(cookies));
			return { success: `Imported "${friendlyName(r.moveSet.name)}" from ${r.from.setName}.` };
		} catch (err) {
			return failFrom(err);
		}
	},

	// The arm MOVES: from wherever it is, through the whole move set / sequence.
	playMoveSet: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const id = field(await request.formData(), 'id');
		if (!id) return fail(400, { error: 'Move set id missing.' });
		try {
			return { play: await playMoveSet(who(locals), id, await selectedRobotArmSet(cookies)) };
		} catch (err) {
			return failFrom(err);
		}
	},

	playSequence: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const id = field(await request.formData(), 'id');
		if (!id) return fail(400, { error: 'Sequence id missing.' });
		try {
			return { play: await playSequence(who(locals), id, await selectedRobotArmSet(cookies)) };
		} catch (err) {
			return failFrom(err);
		}
	}
};
