/**
 * The robot menu on the Run and Stage Calibration cards as a Robot Arm Set
 * picker (ROBOT-ARM-SETS-DESIGN Step 7, 2026-12-10).
 *
 * The pick is this browser's view choice, kept in SET_COOKIE: it is not a
 * setting, so nothing is written to the database and nothing is audited.
 * Everything the page then reads or saves is the picked Set's (its keyed
 * Setup, Home, lease, Pi). With no Set row the menu stays today's robot list.
 */
import { fail, type Cookies } from '@sveltejs/kit';
import { armClientFor, type ArmClient } from './robot-arm-client';
import { getRobotArmSet, selectedRobotArmSet, SET_COOKIE, type RobotArmSetLike } from './robot-arm-set';

/** A year: the pick stays until the operator picks another Set. */
const SET_COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;

export interface SetMenuItem {
	_id: string;
	name: string;
}

/** A Set's name as menus show it: its own name, else "Set <number>". */
export function setLabel(s: Pick<RobotArmSetLike, 'name' | 'number'>): string {
	return s.name || `Set ${s.number}`;
}

/** The menu's Sets, by number, and the picked one. Empty `sets` = no Set row: the page shows its robot list. */
export function setMenu(sets: RobotArmSetLike[], picked: RobotArmSetLike | null): { sets: SetMenuItem[]; setId: string | null } {
	return {
		sets: sets.map((s) => ({ _id: String(s._id), name: setLabel(s) })),
		setId: picked ? String(picked._id) : null
	};
}

export type RememberSetResult = { ok: true; set: RobotArmSetLike } | { ok: false; status: 400 | 404; error: string };

/** Remember the picked Set for this browser (SET_COOKIE). Shared by the switchSet actions and POST /api/robot-arm/set. */
export async function rememberSet(cookies: Cookies, rawSetId: unknown): Promise<RememberSetResult> {
	const setId = String(rawSetId ?? '').trim();
	if (!setId) return { ok: false, status: 400, error: 'Pick A Set' };
	const set = await getRobotArmSet({ setId });
	if (!set) return { ok: false, status: 404, error: 'Set Not Found' };
	cookies.set(SET_COOKIE, set._id, {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		secure: !import.meta.env.DEV,
		maxAge: SET_COOKIE_MAX_AGE_S
	});
	return { ok: true, set };
}

/**
 * The Set this browser picked (SET_COOKIE) and its Pi client. With no Set row
 * `set` is null and `arm` is robotArm: the default Set, with today's env fallback.
 */
export async function pickedArm(cookies: { get(name: string): string | undefined }): Promise<{ set: RobotArmSetLike | null; arm: ArmClient }> {
	const set = await selectedRobotArmSet(cookies);
	return { set, arm: armClientFor(set ?? undefined) };
}

/** The switchSet action: remember the picked Set for this browser. */
export async function pickSet(cookies: Cookies, rawSetId: unknown) {
	const r = await rememberSet(cookies, rawSetId);
	if (!r.ok) return fail(r.status, { error: r.error });
	return { success: `Set: ${r.set.name}.` };
}
