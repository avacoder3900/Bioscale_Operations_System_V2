/**
 * Force a robot back to IDLE from the Run Wizard — master reset for stale/stuck runs.
 * POST /api/opentrons-lab/robots/:id/force-reset
 *
 * "In any circumstance": (1) abort any BIMS run record that's page-owning the robot
 * (wax → 'aborted', reagent → 'Cancelled') so the wizard frees it, AND (2) best-effort
 * stop the robot's own current protocol run + drop any stale maintenance run via
 * the (bridge-aware) robot API. The current run is stopped, never deleted: deleting the
 * robot's current run makes its robot server log two tracebacks on every move and status
 * change until it restarts (B07 2026-12-09/10: 1,354 in one 13-min run), and those writes
 * stalled its SD card for 13-34 s mid-run. A stopped run blocks neither a new protocol
 * run nor a maintenance run. Cartridges are left as-is. Any authenticated
 * manufacturing user can run it (with a confirm in the UI).
 */
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, WaxFillingRun, ReagentBatchRecord, AuditLog, generateId } from '$lib/server/db';
import { getRobot, robotGet, robotPost, robotDelete } from '$lib/server/opentrons/proxy';
// Floor Write API (2026-12-11): on the floor the records part is runs.recoverRun and the audit row logs.appendAudit; null off the floor.
import { floorApiResetRunRecords } from '$lib/server/floor/run-api';
import { floorAudit } from '$lib/server/floor/log-writer';

export const config = { maxDuration: 60 };

// A robot is "locked" in the Run Wizard while a run sits in one of these statuses.
const WAX_PAGE_OWNED = ['Setup', 'Loading', 'Running', 'Awaiting Removal', 'Cooling', 'QC', 'Storage'];
const REAGENT_PAGE_OWNED = ['Setup', 'Loading', 'Running', 'Inspection'];

export const POST: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:write');

	const robot = await getRobot(params.id);
	if (!robot) error(404, 'Robot not found');
	const robotId = String((robot as any)._id);
	const now = new Date();

	await connectDB();

	// 1) Abort the BIMS-side stuck runs that lock the robot (this is what frees the
	//    wizard — it's purely status-driven). Leave cartridges untouched.
	let floorReset: { abortedWaxRuns: number; cancelledReagentRuns: number } | null;
	try {
		floorReset = await floorApiResetRunRecords(robotId);
	} catch (e) {
		error(503, e instanceof Error ? e.message : 'Needs The Internet');
	}
	const waxRes = floorReset
		? { modifiedCount: floorReset.abortedWaxRuns }
		: await WaxFillingRun.updateMany(
				{ 'robot._id': robotId, status: { $in: WAX_PAGE_OWNED } },
				{ $set: { status: 'aborted', abortReason: 'force reset to idle', runEndTime: now, robotReleasedAt: now } }
			);
	const reaRes = floorReset
		? { modifiedCount: floorReset.cancelledReagentRuns }
		: await ReagentBatchRecord.updateMany(
				{ 'robot._id': robotId, status: { $in: REAGENT_PAGE_OWNED } },
				{ $set: { status: 'Cancelled', abortReason: 'force reset to idle', runEndTime: now, robotReleasedAt: now } }
			);

	// 2) Best-effort: clear the robot's own run state (stop the current protocol
	//    run, drop any stale maintenance run). Never fail the reset on
	//    this — the BIMS abort above is what actually frees the wizard.
	const robotActions: string[] = [];
	// False when the robot API couldn't be reached — the Recover button uses it
	// to decide whether the robot server needs a restart too.
	let robotReachable = true;
	try {
		const runsRes = await robotGet(robot as any, '/runs');
		// A 5xx here means the server is up but its engine isn't answering.
		if (runsRes.status >= 500) robotReachable = false;
		if (runsRes.ok) {
			const body = await runsRes.json().catch(() => ({}) as any);
			const currentHref = (body?.links?.current?.href ?? '') as string;
			const currentId = currentHref ? currentHref.split('/').pop() : null;
			if (currentId) {
				// Stop only (see header): never delete the robot's current run.
				const stop = await robotPost(robot as any, `/runs/${currentId}/actions`, { data: { actionType: 'stop' } }).catch(() => null);
				robotActions.push(stop?.ok ? `stopped run ${currentId.slice(0, 8)}` : `run ${currentId.slice(0, 8)} already over`);
			}
		}
		// Stale maintenance run (blocks future maintenance ops).
		const mr = await robotGet(robot as any, '/maintenance_runs/current').catch(() => null);
		if (mr && mr.ok) {
			const mb = await mr.json().catch(() => ({}) as any);
			const mid = mb?.data?.id;
			if (mid) {
				await robotDelete(robot as any, `/maintenance_runs/${mid}`).catch(() => {});
				robotActions.push(`cleared maintenance run ${String(mid).slice(0, 8)}`);
			}
		}
	} catch (e) {
		robotReachable = false;
		robotActions.push(`robot unreachable (${e instanceof Error ? e.message : 'error'}) — BIMS records still cleared`);
	}

	const auditRow = {
		tableName: 'opentrons_robots',
		recordId: robotId,
		action: 'force_reset_to_idle',
		newData: { abortedWaxRuns: waxRes.modifiedCount, cancelledReagentRuns: reaRes.modifiedCount, robotActions }
	};
	if (!(floorReset && (await floorAudit(auditRow)))) {
		await AuditLog.create({ _id: generateId(), ...auditRow, changedAt: now, changedBy: locals.user.username });
	}

	const cleared = waxRes.modifiedCount + reaRes.modifiedCount;
	const message =
		cleared > 0
			? `Reset to idle — aborted ${waxRes.modifiedCount} wax + ${reaRes.modifiedCount} reagent run(s).${robotActions.length ? ' ' + robotActions.join('; ') + '.' : ''}`
			: `No active BIMS run to abort.${robotActions.length ? ' ' + robotActions.join('; ') + '.' : ' Robot was already idle.'}`;

	return json({ ok: true, message, abortedWaxRuns: waxRes.modifiedCount, cancelledReagentRuns: reaRes.modifiedCount, robotActions, robotReachable });
};
