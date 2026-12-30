/**
 * Teach data per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6, 2026-12-10).
 *
 * Poses, move sets and sequences carry `setId`: encoder steps differ from arm
 * to arm, so each Set has its own library. New rows get the Set they were made
 * on. Rows saved before Step 6 have no `setId` and belong to Set 1, so Set 1
 * reads `setId = <Set 1> or missing` and nothing is backfilled. The R2 trash
 * entries of these rows carry the same id in `meta.setId`.
 *
 * Three callers:
 *   a Set        the Teach pages and the Run page: that Set's rows only.
 *   null         no Set row exists yet (before the seed): every row, no stamp.
 *   undefined    a caller not moved to Sets yet (verified runs, Step
 *                Programs, tests): every row, as before; a write gets the
 *                default Set's id.
 */
import { setStamp } from './robot-arm-set';
import type { SetArg } from './robot-arm-set-data';
import { setRowFilter } from './robot-arm-set-logs';

export interface TeachScope {
	set: SetArg;
	/** Spread into a find on robot_arm_poses / _move_sets / _sequences. */
	filter: Record<string, unknown>;
	/** Spread into listArchived() for this Set's R2 trash entries. */
	archiveFilter: Record<string, unknown>;
	/** Spread into a new row. */
	stamp: { setId?: string };
}

/** Pure: the scope of `set`; `defaultSetId` is the stamp of a caller without one. */
export function teachScopeOf(set: SetArg, defaultSetId: string | null): TeachScope {
	if (set === undefined) return { set, filter: {}, archiveFilter: {}, stamp: defaultSetId ? { setId: defaultSetId } : {} };
	if (set === null) return { set, filter: {}, archiveFilter: {}, stamp: {} };
	return { set, filter: setRowFilter(set), archiveFilter: setRowFilter(set, 'meta.setId'), stamp: { setId: String(set._id) } };
}

export async function teachScope(set: SetArg): Promise<TeachScope> {
	const defaultSetId = set === undefined ? ((await setStamp()).setId ?? null) : null;
	return teachScopeOf(set, defaultSetId);
}
