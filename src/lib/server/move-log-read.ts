/**
 * The Movement Log page's read, made while its device syncs run (2026-12-10).
 *
 * The page first reads every OT-2's, the arm Pi's GPIO and video new rows in
 * (seconds, over the bridge and the Pi), then lists the log. Most loads those
 * syncs write nothing, so the list read is started beside them and kept when
 * no robot_arm_moves write was attempted on this server meanwhile; any write
 * (a synced row, a link hop row, anything) means it is read again after the
 * syncs, exactly as before. The result is the same either way; the wait for
 * the list's queries is hidden behind the syncs' wait when nothing changed.
 */
import { robotArmMoveWrites } from './db/models';

export async function readBesideSyncs<T>(
	startSyncs: () => Promise<unknown>,
	read: () => Promise<T>,
	writes: () => number = robotArmMoveWrites
): Promise<T> {
	const before = writes();
	const syncs = startSyncs();
	// A failed early read is not an error yet: it is read again after the syncs.
	const early = read().then(
		(value) => ({ value }),
		() => null
	);
	await syncs;
	const r = await early;
	if (r && writes() === before) return r.value;
	return read();
}
