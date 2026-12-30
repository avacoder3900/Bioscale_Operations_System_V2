/**
 * Import a move set from another Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6,
 * decided 2026-12-10: "a copy per arm. An arm can import another arm's move
 * set as a starting point, then it is edited for that arm").
 *
 * The import is a copy, never a link: a new move set and a new pose for each
 * pose it uses, all stamped with the picked Set. Editing the copy leaves the
 * source alone, and the source's later edits never reach the copy. Camera
 * references and play history stay with the source. Nothing plays: the
 * operator checks the copy on the new arm before using it.
 */
import { connectDB, generateId } from '$lib/server/db';
import { RobotArmMoveSet, RobotArmPose } from '$lib/server/db/models';
import { AnimateError, audit, getMoveSet, listMoveSets } from './robot-arm-animation';
import { getRobotArmSet, type RobotArmSetLike } from './robot-arm-set';
import { setLabel } from './robot-arm-set-picker';
import { teachScope } from './robot-arm-teach-scope';
import type { Keyframe } from '$lib/robot-arm/animation';
import { floorWrite, onFloor } from './floor/api-write';

type User = { _id: string; username: string };

export interface ImportChoice {
	setId: string;
	setName: string;
	moveSets: { _id: string; name: string }[];
}

export interface ImportResult {
	moveSet: { _id: string; name: string };
	poses: { from: string; to: string; name: string }[];
	from: { setId: string; setName: string; _id: string; name: string };
}

/** The first of "<name>", "<name> Copy", "<name> Copy 2", … not in `taken` (lower case); adds it to `taken`. */
export function freeImportName(name: string, taken: Set<string>): string {
	for (let n = 0; n < 1000; n++) {
		const suffix = n === 0 ? '' : n === 1 ? ' Copy' : ` Copy ${n}`;
		const candidate = suffix ? name.slice(0, 80 - suffix.length).trimEnd() + suffix : name.slice(0, 80);
		if (!taken.has(candidate.toLowerCase())) {
			taken.add(candidate.toLowerCase());
			return candidate;
		}
	}
	throw new AnimateError(`Too many copies of "${name}" already.`);
}

/** The other Sets' live move sets, for the Import menu. Empty with one Set or none, so the page shows no Import. */
export async function importChoices(picked: RobotArmSetLike | null, sets: RobotArmSetLike[]): Promise<ImportChoice[]> {
	if (!picked || sets.length < 2) return [];
	const out: ImportChoice[] = [];
	for (const s of sets) {
		if (String(s._id) === String(picked._id)) continue;
		const moveSets = (await listMoveSets(s)).filter((m) => !m.archived).map((m) => ({ _id: m._id, name: m.name }));
		out.push({ setId: String(s._id), setName: setLabel(s), moveSets });
	}
	return out;
}

/** Copy move set `moveSetId` of Set `fromSetId` into `into`, with its own copy of each pose it uses. */
export async function importMoveSet(user: User, input: { fromSetId: unknown; moveSetId: unknown }, into: RobotArmSetLike | null): Promise<ImportResult> {
	if (!into) throw new AnimateError('No Robot Arm Set to import into.', 409);
	const fromSetId = String(input.fromSetId ?? '').trim();
	const moveSetId = String(input.moveSetId ?? '').trim();
	if (!fromSetId || !moveSetId) throw new AnimateError('Pick a move set to import.');
	if (fromSetId === String(into._id)) throw new AnimateError('That move set is already on this Set.');
	await connectDB();
	const from = await getRobotArmSet({ setId: fromSetId });
	if (!from) throw new AnimateError('Set not found.', 404);

	const src = await getMoveSet(moveSetId, from);
	if (!src || src.archived) throw new AnimateError('Move set not found.', 404);
	const fromScope = await teachScope(from);
	const intoScope = await teachScope(into);

	const poseIds = [...new Set(src.keyframes.filter((k) => !k.fire && k.poseId).map((k) => k.poseId))];
	const srcPoses = (await RobotArmPose.find({ _id: { $in: poseIds }, ...fromScope.filter }).select('-lastPlay').lean()) as any[];
	if (srcPoses.length !== poseIds.length) throw new AnimateError('That move set uses a pose that no longer exists.', 409);
	const byId = new Map(srcPoses.map((p) => [String(p._id), p]));

	const takenPoses = new Set(((await RobotArmPose.find({ ...intoScope.filter, archivedAt: null }).select('name').lean()) as any[]).map((p) => String(p.name).toLowerCase()));
	const takenSets = new Set(((await RobotArmMoveSet.find({ ...intoScope.filter, archivedAt: null }).select('name').lean()) as any[]).map((m) => String(m.name).toLowerCase()));

	const by = { _id: user._id, username: user.username };
	const poseMap = new Map<string, string>();
	const poses: ImportResult['poses'] = [];
	const newPoses = poseIds.map((oldId) => {
		const p = byId.get(oldId);
		const _id = generateId();
		const name = freeImportName(String(p.name), takenPoses);
		poseMap.set(oldId, _id);
		poses.push({ from: oldId, to: _id, name });
		return { _id, ...intoScope.stamp, name, positions: (p.positions ?? []).map(Number), basis: p.basis === 'goal' ? 'goal' : 'reading', notes: p.notes ?? null, createdBy: by };
	});
	const keyframes: Keyframe[] = src.keyframes.map((k) => (k.fire ? { ...k } : { ...k, poseId: poseMap.get(k.poseId)! }));
	const _id = generateId();
	const name = freeImportName(src.name, takenSets);

	const created: string[] = [];
	const moveSet = { _id, ...intoScope.stamp, name, notes: src.notes, keyframes, rateHz: src.rateHz, createdBy: by, updatedBy: by };
	// The floor (Floor Write API, 2026-12-11): one call per new record; a half import is archived, never deleted.
	const floor = onFloor();
	const insert = async (kind: 'Pose' | 'MoveSet', doc: { _id: string } & Record<string, unknown>) => {
		const { _id: id, ...rest } = doc;
		await floorWrite(`settings.create${kind}`, { data: { id, doc: rest } });
	};
	try {
		for (const p of newPoses) {
			if (floor) await insert('Pose', p);
			else await RobotArmPose.create(p);
			created.push(p._id);
		}
		if (floor) await insert('MoveSet', moveSet);
		else await RobotArmMoveSet.create(moveSet);
	} catch (err) {
		// No half import: take back the poses already written.
		if (floor) {
			for (const id of created) await floorWrite('settings.archivePose', { target: { id }, data: {} }).catch(() => {});
		} else if (created.length) await RobotArmPose.deleteMany({ _id: { $in: created } }).catch(() => {});
		throw err;
	}

	const fromRef = { setId: String(from._id), setName: setLabel(from), _id: src._id, name: src.name };
	for (const p of poses) {
		await audit(user, 'robot_arm.animate.pose_import', 'robot_arm_poses', p.to, { name: p.name, setId: String(into._id), from: { setId: fromRef.setId, _id: p.from } });
	}
	await audit(user, 'robot_arm.animate.move_set_import', 'robot_arm_move_sets', _id, {
		name,
		setId: String(into._id),
		from: fromRef,
		keyframes: keyframes.length,
		poses
	});
	return { moveSet: { _id, name }, poses, from: fromRef };
}
