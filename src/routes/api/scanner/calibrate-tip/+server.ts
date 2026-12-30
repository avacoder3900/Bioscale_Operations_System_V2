/**
 * Robot-side tip calibration (NATIVE-CALIBRATION-SYSTEM PRD 4).
 * POST /api/scanner/calibrate-tip
 *   { robotId, mount?, tipWell?, runId?, pipetteId?,
 *     calibrator?: { x?, y?, z? } }   ← probe HERE instead of the saved point
 *
 * Enqueues a kind:'calibrate_tip' Ot2BridgeCommand. The ot2-bridge daemon picks
 * up a tip, touches it against the calibrator's limit switches over serial
 * (replicating the protocols' pick_up_and_calibrate_tip), and posts back the
 * per-tip adjust{x,y} — how far the bent tip is off nominal. BIMS stores that
 * for the jog session and applies it to subsequent move-to so tuning is done
 * against a tip-zeroed reference (else captured geometry double-counts the bend).
 *
 * The tip type is the CALLER'S explicit `tipProfile` — never derived from the
 * mount. It and the calibrator point both come from
 * $lib/server/services/deck-calibration/tip-calibrator (single source of truth).
 *
 * TEACH FLOW: the deck-calibration wizard jogs the tip onto the fixture and then
 * sends that live position as `calibrator`, so the probe runs AT the jogged
 * point rather than at whatever was saved last time. Nothing is persisted here —
 * on success the page calls its own `saveCalibrator` action with the result.
 *
 * ROBOT-VALIDATION-GATED: the serial-probe motion + the carriage-frame math in
 * the daemon are carried verbatim from the .py and need a live robot + the
 * calibrator fixture on the wire to verify. `probed` is only ever a real reading
 * from the robot (null otherwise) — never a default or an echo of what we asked
 * for. Synchronous wait (~probe is ~1-2min); a bridge that never answers comes
 * back as { success: false, probed: null, error } rather than an HTTP throw, so
 * the wizard can show the operator what happened instead of a red 504.
 *
 * TAILNET LINE (OT2-TAILNET-5 S6, opt-in via body `line: 'tailnet'`):
 *   phase 'prepare' (default) -> the same guards, tiprack + calibrator
 *     resolution and payload as the queue line, but no queue write; returns
 *     { success, line, job: { jobId, kind: 'calibrate_tip', payload },
 *       calibrator, calibratorSource } for the browser to POST to /bridge/jobs.
 *   phase 'confirm' -> send the SAME request body again plus the /bridge job
 *     snapshot { jobId, status, result, error }. The inputs are re-resolved
 *     here (never trusted from the browser) and the SAME completion half runs:
 *     readProbeResult, AuditLog 'calibrate_tip' (stamped line:'tailnet'), the
 *     same ProbeResponse shape. Idempotent per jobId: a second confirm returns
 *     the recorded reading (+ duplicate: true) and writes no second AuditLog.
 *   The browser half lives in $lib/opentrons/studio-bridge-jobs
 *   (calibrateTipOverBridge): prepare → /bridge submit (never retried) →
 *   /bridge/jobs/:id progress → confirm. Prepare writes nothing, so a failed
 *   submit leaves no row to close.
 *   409 when the robot is not on the tailnet line here (two-key gate), or this deployment has no OT2_BRIDGE_TOKEN_SECRET (bridgeJobGate).
 */
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { robotControlRefusalForRobot } from '$lib/server/robot-control';
import { resolveLabwareDefinition } from '$lib/server/services/deck-calibration/resolve';
import { requirePermission } from '$lib/server/permissions';
import {
	connectDB,
	OpentronsRobot,
	Ot2BridgeCommand,
	AuditLog,
	generateId
} from '$lib/server/db';
import { getRobot, bridgeDeviceIdForRobot } from '$lib/server/opentrons/proxy';
import { bridgeJobGate, isTailnetLineRequest } from '$lib/server/opentrons/bridge-token';
import { FloorWriteError, auditRow, floorWriteNow, floorWritesOn } from '$lib/server/floor/motion-writes';
import { floorRecordId } from '$lib/server/services/deck-calibration/scanner-sets-floor';
import {
	TIP_PROFILE,
	asTipProfile,
	resolveCalibratorPoint,
	applyCalibratorOverride,
	readProbeResult,
	type CalMount,
	type CalPoint,
	type CalSource
} from '$lib/server/services/deck-calibration/tip-calibrator';

export const config = { maxDuration: 300 };

const POLL_INTERVAL_MS = 500;
const WAIT_TIMEOUT_MS = 240_000;
const COMMAND_TTL_MS = 270_000;

// MERGE NOTE (2026-08-21): master's TIP_FOR_MOUNT is deliberately NOT kept. It
// maps mount → tip type, which is the inference this branch exists to remove —
// the pipettes are not fixed to mounts on this fleet, and reading the tiprack or
// the probe depth off the mount is the 6.309 mm error. TIP_PROFILE (keyed by the
// operator's explicit choice) replaces it. Master's `profile` payload field from
// 4b3209eb6 is kept below; on this side it is simply tipProfile itself.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Shape returned on every non-guard outcome, so the wizard can render one way. */
type ProbeResponse = {
	success: boolean;
	error?: string;
	probed: CalPoint | null;
	probedSource: string | null;
	adjust: { x: number; y: number } | null;
	/** Exactly where we told the robot to probe, and where that point came from. */
	calibrator: CalPoint;
	calibratorSource: CalSource;
	result?: unknown;
};

/**
 * A probe that never produced a reading. Not an HTTP error: the request was
 * valid, the robot just didn't answer — the operator needs the message, not a
 * stack trace. probed stays null; we never fill it in with the commanded point.
 */
const noReading = (
	message: string,
	calibrator: CalPoint,
	calibratorSource: CalSource
): ProbeResponse => ({
	success: false,
	error: message,
	probed: null,
	probedSource: null,
	adjust: null,
	calibrator,
	calibratorSource
});

const JOB_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

/** The floor: queue the calibrate_tip job through the Floor Write API (not queued offline). */
async function enqueueOnFloor(id: string, enqueue: Record<string, unknown>): Promise<{ _id: string }> {
	try {
		await floorWriteNow('opentron.tipCalibrationJob', { target: { id }, data: { enqueue } });
	} catch (e) {
		error(e instanceof FloorWriteError ? e.status : 502, e instanceof Error ? e.message : 'Tip Calibration Not Sent');
	}
	return { _id: id };
}

/**
 * The completion half, shared by both lines: turn the daemon's result body into
 * the wizard's ProbeResponse and audit a real reading. Never fills `probed` in
 * with the commanded point.
 */
async function completeProbe(
	resultBody: unknown,
	ctx: {
		calibrator: CalPoint;
		calibratorSource: CalSource;
		audit: { tableName: string; recordId: string; newData: Record<string, unknown> };
		username: string;
	}
): Promise<ProbeResponse> {
	const { calibrator, calibratorSource } = ctx;
	// The reading, straight from the robot. Null when it sent nothing usable.
	const { probed, probedSource, adjust } = readProbeResult(resultBody, calibrator);
	if (!adjust) {
		return noReading(
			'The robot finished the probe but reported no measurement — nothing was taught. Check the calibrator wiring and try again.',
			calibrator,
			calibratorSource
		);
	}
	const row = {
		tableName: ctx.audit.tableName,
		recordId: ctx.audit.recordId,
		action: 'calibrate_tip',
		newData: {
			...ctx.audit.newData,
			calibrator,
			calibratorSource,
			adjust,
			probed,
			probedSource,
			result: resultBody
		},
		changedAt: new Date(),
		changedBy: ctx.username
	};
	// The floor (Floor Write API wave 3): logs.appendAudit, queued when offline.
	if (floorWritesOn()) await auditRow(row);
	else await AuditLog.create({ _id: generateId(), ...row });
	// No fixture write here — the page persists the taught point via
	// its saveCalibrator action once the operator accepts this reading.
	return {
		success: true,
		probed,
		probedSource,
		adjust,
		calibrator,
		calibratorSource,
		result: resultBody
	};
}

export const POST: RequestHandler = async ({ request, locals, url }) => {
	if (!locals.user) error(401, 'Not authenticated');
	requirePermission(locals.user, 'manufacturing:write');
	const user = locals.user;

	const body = await request.json().catch(() => ({}) as any);
	const tailnet = isTailnetLineRequest(body, url);
	const robotId = body?.robotId?.toString().trim();
	// Both of these fail CLOSED. `mount` used to silently fall back to 'left'
	// for any unrecognised value, and the calibration Z used to be derived from
	// it — so a caller that sent nothing got a real probe at a guessed depth.
	const rawMount = body?.mount?.toString().trim();
	if (rawMount !== 'left' && rawMount !== 'right') {
		error(400, "mount must be exactly 'left' or 'right'");
	}
	const mount: CalMount = rawMount;
	// Which tip is on that mount is an operator choice; it is never inferred
	// from the mount, because the pipettes are not fixed to mounts on this fleet.
	const tipProfile = asTipProfile(body?.tipProfile);
	if (!tipProfile) {
		error(400, "tipProfile must be exactly 'wax' (p20) or 'reagent' (p300)");
	}
	const tipWell = body?.tipWell?.toString().trim() || 'A1';
	// ATTACHED mode: probe inside the studio's open maintenance run (tip already
	// picked up there) so the tip + run survive for deck tuning. Both required.
	const studioRunId = body?.runId?.toString().trim() || null;
	const studioPipetteId = body?.pipetteId?.toString().trim() || null;
	if (!robotId) error(400, 'robotId required');

	let robot = await getRobot(robotId);
	if (!robot) {
		await connectDB();
		robot = (await OpentronsRobot.findOne({ legacyRobotId: robotId, isActive: { $ne: false } }).lean()) as any;
	}
	if (!robot) error(404, 'Robot not found');
	// Floor-only robot control: tip calibration moves the pipette (a tailnet confirm only records one that ran).
	if (!(tailnet && body?.phase === 'confirm')) {
		const controlRefusal = await robotControlRefusalForRobot(String(robot._id));
		if (controlRefusal) error(403, controlRefusal);
	}
	if (tailnet) {
		const gate = bridgeJobGate(robot);
		if (!gate.ok) error(409, gate.reason);
	}

	await connectDB();

	// Tiprack from the OPERATOR'S tip profile (branch), resolved through master's
	// strict versioned resolver (94e0a172b) rather than a bare loadName lookup.
	const tipSpec = TIP_PROFILE[tipProfile];
	let tipDef: any;
	try {
		({ doc: tipDef } = await resolveLabwareDefinition(tipSpec.loadName, { strict: true }));
	} catch (e) {
		throw error(400, e instanceof Error ? e.message : `Tiprack '${tipSpec.loadName}' not in the BIMS labware library`);
	}

	// Calibrator point: the MOUNTED DECK's fixture → legacy robot row → 'global'
	// → .py default (2026-08-28: the fixture rides on the carriage, so it is
	// keyed by deck). The Studio sends the deck it is teaching.
	const deckLoadName = body?.deckLoadName?.toString().trim() || null;
	const deckKey = body?.deckKey?.toString().trim() || null;
	const saved = await resolveCalibratorPoint(String(robot._id), tipProfile, { deckKey, deckLoadName });
	// … then the operator's jogged point wins, axis by axis, when they sent one.
	const { point: calibrator, overridden } = applyCalibratorOverride(saved.point, body?.calibrator);
	const calibratorSource: CalSource = overridden ? 'jogged' : saved.source;
	const { x: calX, y: calY, z: zCal } = calibrator;

	const deviceId = bridgeDeviceIdForRobot(robot);
	const calibratePayload = {
		pipetteMount: mount,
		// Which fill's probe recipe the daemon must use. The X probe starts
		// from a different point in the wax and reagent protocols, and the
		// adjust is a function of travel-to-switch — so measuring a reagent
		// tip against the wax start biases it ~0.8mm, wider than a 1.8mm
		// hole's radius. The daemon can infer this from the tiprack, but
		// sending it explicitly means a renamed rack can never silently
		// change how a deck is taught.
		// On this side the profile IS the operator's explicit choice, not a lookup.
		profile: tipProfile,
		calibrator: { x: calX, y: calY, z: zCal },
		tiprack: {
			definition: tipDef.definition,
			namespace: tipDef.namespace ?? '',
			loadName: tipSpec.loadName,
			version: tipDef.version ?? 1,
			slot: '11',
			tipWell
		},
		// Present → daemon probes inside this run and keeps the tip on.
		...(studioRunId && studioPipetteId ? { runId: studioRunId, pipetteId: studioPipetteId } : {})
	};

	if (tailnet) {
		if (body?.phase !== 'confirm') {
			return json({
				success: true,
				line: 'tailnet',
				job: { jobId: generateId(), kind: 'calibrate_tip', payload: calibratePayload },
				calibrator,
				calibratorSource
			});
		}
		const jobId = body?.jobId?.toString() ?? '';
		if (!JOB_ID_RE.test(jobId)) error(400, 'jobId required to confirm a tailnet tip calibration');
		// Idempotent confirm (R2): a repeated confirm for the same /bridge job —
		// e.g. the browser retrying after a lost answer — returns the reading
		// already recorded instead of writing a second 'calibrate_tip' AuditLog.
		const recorded = (await AuditLog.findOne({
			tableName: 'ot2_bridge_jobs',
			recordId: jobId,
			action: 'calibrate_tip'
		})
			.select('newData')
			.lean()) as any;
		if (recorded?.newData) {
			const d = recorded.newData;
			return json({
				success: true,
				probed: d.probed ?? null,
				probedSource: d.probedSource ?? null,
				adjust: d.adjust ?? null,
				calibrator: d.calibrator ?? calibrator,
				calibratorSource: d.calibratorSource ?? calibratorSource,
				result: d.result,
				duplicate: true
			});
		}
		if (body?.status !== 'completed') {
			return json(
				noReading(
					(typeof body?.error === 'string' && body.error) ||
						`Tip calibration ${body?.status ?? 'failed'} on the robot — nothing was taught.`,
					calibrator,
					calibratorSource
				)
			);
		}
		return json(
			await completeProbe(body?.result, {
				calibrator,
				calibratorSource,
				audit: {
					tableName: 'ot2_bridge_jobs',
					recordId: jobId,
					newData: { robotId: String(robot._id), deviceId, mount, bridgeJobId: jobId, line: 'tailnet' }
				},
				username: user.username
			})
		);
	}

	// The floor (Floor Write API wave 3): the job goes up as opentron.tipCalibrationJob, sent now
	// (it moves the pipette). The cloud puts the tip rack's stored definition in it.
	const onFloor = floorWritesOn();
	const cmd = onFloor
		? await enqueueOnFloor(floorRecordId(), {
				robotId: String(robot._id),
				deviceId,
				tiprackId: String(tipDef._id),
				payload: {
					pipetteMount: mount,
					profile: tipProfile,
					calibrator: { x: calX, y: calY, z: zCal },
					tipWell,
					...(studioRunId && studioPipetteId ? { runId: studioRunId, pipetteId: studioPipetteId } : {})
				}
			})
		: await Ot2BridgeCommand.create({
				_id: generateId(),
				robotId: String(robot._id),
				deviceId,
				kind: 'calibrate_tip',
				payload: calibratePayload,
				ttlMs: COMMAND_TTL_MS,
				requestedBy: user.username
			});

	const deadline = Date.now() + WAIT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const doc = (await Ot2BridgeCommand.findById(cmd._id).select('status result error').lean()) as any;

		if (doc?.status === 'completed') {
			return json(
				await completeProbe(doc.result?.body, {
					calibrator,
					calibratorSource,
					audit: {
						tableName: 'ot2_bridge_commands',
						recordId: cmd._id,
						newData: { robotId: String(robot._id), deviceId, mount }
					},
					username: user.username
				})
			);
		}
		if (doc?.status === 'failed' || doc?.status === 'expired') {
			return json(
				noReading(
					doc.error || `Tip calibration ${doc.status} on the robot — nothing was taught.`,
					calibrator,
					calibratorSource
				)
			);
		}
		await sleep(POLL_INTERVAL_MS);
	}

	if (onFloor) {
		await floorWriteNow('opentron.tipCalibrationJob', { target: { id: cmd._id }, data: { expire: { reason: 'BIMS gave up waiting for the bridge daemon' } } }).catch(() => {});
	} else await Ot2BridgeCommand.updateOne(
		{ _id: cmd._id, status: { $in: ['pending', 'claimed'] } },
		{ $set: { status: 'expired', error: 'BIMS gave up waiting for the bridge daemon', completedAt: new Date() } }
	).catch(() => {});
	return json(
		noReading(
			"The robot's bridge did not respond within " +
				Math.round(WAIT_TIMEOUT_MS / 1000) +
				"s — is the bridge daemon online? Nothing was taught.",
			calibrator,
			calibratorSource
		)
	);
};
