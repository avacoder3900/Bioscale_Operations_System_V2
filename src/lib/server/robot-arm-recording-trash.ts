/**
 * The recording trash per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6, 2026-12-10).
 *
 * A recording is a file on one arm Pi, so two Pis can hold recordings with
 * the same name. A trashed recording's row carries the Set of the Pi it came
 * from, the Recover list shows the Set's own rows (Set 1 also those from
 * before Sets), and a Set N copy goes under `<setId>/` in R2. Set 1 keeps
 * today's keys; existing copies never move (each row keeps its r2Key).
 */
import { resolveSet, type RobotArmSetLike } from './robot-arm-set';
import { setR2Key, type SetArg } from './robot-arm-set-data';
import { setIdStamp, setRowFilter } from './robot-arm-set-logs';

export const RECORDING_TRASH_PREFIX = 'robot-arm/deleted-recordings';

/** The R2 key of a NEW trash copy with row id `id` for this Set. */
export function recordingTrashKey(set: RobotArmSetLike | null, id: string): string {
	return setR2Key(set, `${RECORDING_TRASH_PREFIX}/${id}.json`);
}

/** Key, stamp and list filter for the Set (left out = the default Set). */
export async function recordingTrashFor(set?: SetArg): Promise<{
	key: (id: string) => string;
	stamp: { setId?: string };
	filter: Record<string, unknown>;
}> {
	const s = await resolveSet(set);
	return { key: (id) => recordingTrashKey(s, id), stamp: setIdStamp(s), filter: setRowFilter(s) };
}
