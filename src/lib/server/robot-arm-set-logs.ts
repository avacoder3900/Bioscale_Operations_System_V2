/**
 * Reading the arm logs by Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 7, "Rows Written
 * Before Step 4", 2026-12-10).
 *
 * Every log write stamps `setId` since Step 4. Older rows were never
 * rewritten (the logs are immutable), so a reader asks for the Set's own rows
 * and, for Set 1 only, the rows without `setId` that the rule gives Set 1:
 *
 *   robot_arm_moves, no robot (arm, GPIO, video, link rows)   Set 1
 *   robot_arm_moves, robot._id = Set 1's Opentron             Set 1
 *   robot_arm_moves, robot._id = any other Opentron            no Set
 *   changes, chute scans, test runs, verified runs, arm runs   Set 1
 *
 * A null Set (no robot_arm_sets row yet, or the lookup failed) filters
 * nothing: today's behaviour, every row.
 *
 * Indexes: `{ setId, at }` serves both branches of the Set 1 query on every
 * log collection (`setId: null` matches a missing field in the index);
 * robot_arm_moves also has `{ setId, device, at }` for one device's page.
 */
import type { RobotArmSetLike } from './robot-arm-set';

type Filter = Record<string, unknown>;

/** Set 1 owns the log rows written before Step 4 (no `setId`). */
export function ownsUnstampedRows(set: Pick<RobotArmSetLike, 'number'> | null | undefined): boolean {
	return set?.number === 1;
}

/**
 * The filter for one Set's rows in robot_arm_changes, robot_arm_chute_scans,
 * robot_arm_test_runs, robot_arm_verified_runs and robot_arm_runs.
 */
export function setLogFilter(set: Pick<RobotArmSetLike, '_id' | 'number'> | null | undefined): Filter {
	if (!set) return {};
	return ownsUnstampedRows(set) ? { setId: { $in: [set._id, null] } } : { setId: set._id };
}

/** The filter for one Set's rows in robot_arm_moves: OT-2 rows without `setId` go by their robot. */
export function setMoveFilter(set: Pick<RobotArmSetLike, '_id' | 'number' | 'opentron'> | null | undefined): Filter {
	if (!set) return {};
	if (!ownsUnstampedRows(set)) return { setId: set._id };
	const robotId = set.opentron?.robotId;
	return {
		$or: [{ setId: set._id }, { setId: null, 'robot._id': robotId ? { $in: [null, robotId] } : null }]
	};
}

/** Both filters; an empty one drops out. */
export function andFilter(a: Filter, b: Filter): Filter {
	if (!Object.keys(b).length) return a;
	if (!Object.keys(a).length) return b;
	return { $and: [a, b] };
}

/** `{ setId }` for a new row written for `set`; `{}` when there is no Set row. */
export function setIdStamp(set: Pick<RobotArmSetLike, '_id'> | null | undefined): { setId?: string } {
	return set?._id ? { setId: set._id } : {};
}
