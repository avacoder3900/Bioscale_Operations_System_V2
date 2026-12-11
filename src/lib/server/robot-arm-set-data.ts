/**
 * Calibrate data per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6, 2026-12-10).
 *
 * Camera presets, AprilTags, tag and pose calibrations, recording clean-ups
 * and the R2 trash rows belong to one Set's arm and camera. New rows carry
 * `setId`; reads ask for the Set's own rows.
 *
 * Zero-downtime rule: rows written before Step 6 have no `setId` and belong
 * to Set 1. They are never rewritten, so Set 1 reads "its id or none" and
 * Set N reads its id only (setRowFilter / setIdStamp in robot-arm-set-logs).
 * With no Set row at all (before the seed runs) nothing is stamped or
 * filtered: today's behaviour.
 *
 * R2 keys: Set 1 keeps today's keys for new uploads too; Set N's new uploads
 * get a `<setId>/` prefix, so recordings with the same name on two Pis never
 * share a key. Existing objects are never moved; every row keeps the key it
 * was written with.
 */
import { getRobotArmSet, resolveSet, type RobotArmSetLike } from './robot-arm-set';
import { ownsUnstampedRows, setIdStamp, setRowFilter } from './robot-arm-set-logs';

/** A Set as the functions here take it: undefined = the default Set, null = no Set row. */
export type SetArg = RobotArmSetLike | null | undefined;

/** The R2 key for a NEW upload of this Set: Set 1 (and no Set row) keep `key`; Set N gets `<setId>/key`. */
export function setR2Key(set: RobotArmSetLike | null, key: string): string {
	return set && !ownsUnstampedRows(set) ? `${set._id}/${key}` : key;
}

/**
 * setR2Key for a NEW upload about a row of `setId`: no setId (a row from before
 * Sets, Set 1's) keeps `key`; a Set that cannot be looked up is not Set 1 for
 * certain, so its upload stays under its own id.
 */
export async function setR2KeyForId(setId: string | null | undefined, key: string): Promise<string> {
	if (!setId) return key;
	const set = await getRobotArmSet({ setId });
	return set ? setR2Key(set, key) : `${setId}/${key}`;
}

/** setRowFilter for a SetArg (undefined = the default Set). */
export async function setDataFilterFor(set?: SetArg): Promise<Record<string, unknown>> {
	return setRowFilter(await resolveSet(set));
}

/** setIdStamp for a SetArg (undefined = the default Set). */
export async function setDataStampFor(set?: SetArg): Promise<{ setId?: string }> {
	return setIdStamp(await resolveSet(set));
}
