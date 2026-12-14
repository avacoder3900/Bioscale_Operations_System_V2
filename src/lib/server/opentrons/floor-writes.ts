/**
 * The Opentron routes' way into the Floor Write API (wave 3, 2026-12-11).
 *
 *   if (onFloor()) await floorWriteHttp('opentron.updateRobot', { target: { id }, data });
 *   else await OpentronsRobot.updateOne(...);          // off the floor: exactly as before
 *
 * floorWriteHttp answers a refused or unsent call as the route's own HTTP error
 * (the API's status and short message). Audit rows go through auditRow
 * (floor/motion-writes.ts): logs.appendAudit on the floor, AuditLog.create off it.
 */
import { error } from '@sveltejs/kit';
import { floorWrite, FloorWriteError, onFloor, type FloorWriteRequest } from '$lib/server/floor/api-write';

export { onFloor };
export { auditRow } from '$lib/server/floor/motion-writes';

/** The HTTP status a refused floor write answers with. */
export function floorWriteStatus(e: FloorWriteError): number {
	return e.status >= 400 && e.status <= 599 ? e.status : 503;
}

/** floorWrite, with a refusal thrown as the route's HTTP error. */
export async function floorWriteHttp<T = Record<string, any>>(permission: string, req: FloorWriteRequest, opts: { queue?: boolean } = {}): Promise<T | null> {
	try {
		return await floorWrite<T>(permission, req, opts);
	} catch (e) {
		if (e instanceof FloorWriteError) error(floorWriteStatus(e), e.message);
		throw e;
	}
}
