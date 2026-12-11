/**
 * Robot Arm — Remote Control.
 *
 * Form actions hit the Pi via robotArmClient. The Pi enforces
 * single-active-session and emits events through the existing webhook
 * pipeline; the run shows up in Teach › Teleop Sessions.
 *
 * Per Robot Arm Set (2026-12-10): every Pi call, the run holder and the
 * connection log are of the Set picked on the arm pages (SET_COOKIE), the
 * default Set when none is picked, and so is the recording trash
 * (robot-arm-recording-trash). Datasets are not kept per Set yet.
 */
import { fail, redirect } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection';
import { DeviceEvent, generateId } from '$lib/server/db';
import { auditRow } from '$lib/server/floor/motion-writes';
import { RobotArmDataset, RobotArmDeletedRecording } from '$lib/server/db/models';
import { requirePermission } from '$lib/server/permissions';
import {
	recordingStem,
	type ArmClient,
	type RecordingExport
} from '$lib/server/robot-arm-client';
import { setKeys } from '$lib/server/robot-arm-set';
import { floorEnabled } from '$lib/server/floor/config';
import { pickedArm } from '$lib/server/robot-arm-set-picker';
// Via the Worker, not the S3 client: production's direct R2 credentials are
// not valid, and the Worker is the path the rest of the app uploads through.
import { downloadViaWorker } from '$lib/server/services/r2';
// Upload + read back + compare: the Pi copy is only deleted once R2 provably holds it.
import { uploadVerified } from '$lib/server/robot-arm-archive';
// The trash per Robot Arm Set (Step 6): rows carry the Set of the Pi this page talks to (the default Set).
import { recordingTrashFor } from '$lib/server/robot-arm-recording-trash';
import { deriveArmHolder } from '$lib/server/robot-arm-lock';
import { stopArm } from '$lib/server/robot-arm-stop';
import { floorAudit, floorWrite, onFloor } from '$lib/server/floor/api-write';
import { updateRecord } from '$lib/server/floor/record-writes';
import type { Actions, PageServerLoad } from './$types';

// Connection log. Recorded here rather than pushed by the Pi, because the event
// that matters most — "BIMS cannot reach the arm" — is only observable from this
// side. Rows go in the shared immutable `device_events` collection (30-day TTL),
// under the Set's arm Pi device id ('robot-arm-pi' for Set 1, setKeys).
const ARM_CONNECTION_EVENT = 'robot_arm.connection';
// Same-state heartbeat floor. Deliberately coarse: /devices renders
// DeviceEvent.find() UNFILTERED with limit(100), so a chatty arm heartbeat would
// bury an unrelated page. Hourly keeps an anchor row inside the 30-day TTL
// without crowding that list.
const ARM_HEARTBEAT_MS = 60 * 60 * 1000;
// A state CHANGE still won't write if an identical-state row landed this
// recently — kills Refresh-mashing and instantaneous flapping.
const ARM_CHANGE_DEDUPE_MS = 30_000;
const ARM_LOG_LIMIT = 20;

// Recording trash. Deleted recordings are kept in R2 for this long, then the
// purge-deleted-recordings cron removes them. Users cannot purge early.
const RECORDING_TRASH_DAYS = 30;

// Normalized to {value, error} rather than a union, so the page doesn't need
// hand-written type guards to tell a session from an outage.
async function safeActive(robotArm: ArmClient) {
	try {
		const res = await robotArm.getActive();
		return { active: res.active ?? null, activeError: null };
	} catch (err) {
		return { active: null, activeError: (err as Error).message };
	}
}

async function safeRecordings(robotArm: ArmClient) {
	try {
		const res = await robotArm.listRecordings();
		return res.recordings;
	} catch {
		return [];
	}
}

// ARM-01 S2. A Pi outage must render a degraded connection panel, never a 500 —
// so the error is data, not a throw. The panel shows the configured base URL
// alongside it, because "cannot reach" without the URL you're failing to reach
// is not a diagnosis.
async function safePreflight(robotArm: ArmClient) {
	try {
		return { preflight: await robotArm.preflight(), preflightError: null };
	} catch (err) {
		return { preflight: null, preflightError: (err as Error).message };
	}
}

interface ConnectionRow {
	_id: string;
	success: boolean;
	errorMessage?: string | null;
	eventData?: Record<string, unknown> | null;
	createdAt: string | Date;
}

/**
 * Append a connection-log row, but only when it says something new: on an
 * up<->down transition, or once an hour while the state is steady.
 *
 * `device_events` is an immutable log — updateOne/findOneAndUpdate are blocked by
 * middleware — so there is no atomic upsert available and this read-then-write is
 * racy across concurrent tabs. That is acceptable: the worst case is two adjacent
 * rows in the same state a few milliseconds apart, in an append-only TTL'd
 * telemetry log that nothing reads for correctness.
 *
 * Returns the row it wrote, or null if it decided not to write.
 */
async function recordConnection(
	deviceId: string,
	baseUrl: string | null,
	up: boolean,
	preflight: { ok?: boolean; checks?: Record<string, { ok?: boolean; value?: boolean } | undefined> } | null,
	errorMessage: string | null,
	previous: ConnectionRow | null
): Promise<ConnectionRow | null> {
	try {
		const prevUp = previous ? previous.success === true : null;
		const ageMs = previous ? Date.now() - new Date(previous.createdAt).getTime() : Infinity;
		const changed = prevUp !== null && prevUp !== up;

		if (changed && ageMs < ARM_CHANGE_DEDUPE_MS) return null;
		if (!changed && prevUp !== null && ageMs < ARM_HEARTBEAT_MS) return null;

		const row = {
			_id: generateId(),
			deviceId,
			eventType: ARM_CONNECTION_EVENT,
			success: up,
			errorMessage: up ? undefined : (errorMessage ?? '').slice(0, 500),
			eventData: {
				reason: changed ? 'change' : 'heartbeat',
				previous: prevUp === null ? null : prevUp ? 'up' : 'down',
				preflightOk: preflight?.ok ?? null,
				dryRun: preflight?.checks?.dry_run?.value ?? null,
				leaderOk: preflight?.checks?.leader_port?.ok ?? null,
				followerOk: preflight?.checks?.follower_port?.ok ?? null,
				baseUrl,
				// The mechanism that observed this, deliberately NOT the user who was
				// looking — a connection log should not become a surveillance log.
				observedBy: 'control-page-load'
			},
			createdAt: new Date()
		};

		// On the floor with a logged-in user behind it: the Floor Write API (logs.appendDeviceEvent); else as always.
		const floor = floorEnabled() ? await (await import('$lib/server/floor/log-writer')).floorDeviceEvent(row) : null;
		if (!floor) await DeviceEvent.create(row);
		return row as unknown as ConnectionRow;
	} catch {
		// Telemetry must never break the page it describes — same posture as the
		// safe* wrappers above.
		return null;
	}
}

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	await connectDB();
	const { set, arm: robotArm } = await pickedArm(cookies);
	const deviceId = setKeys(set).deviceEventId;
	const trashSet = await recordingTrashFor(set);

	const [activeResult, piRecordings, dbDatasets, preflightResult, holder, logRows, trash] =
		await Promise.all([
			safeActive(robotArm),
			safeRecordings(robotArm),
			RobotArmDataset.find({}).select('_id name path').sort({ recordedAt: -1 }).limit(50).lean(),
			safePreflight(robotArm),
			deriveArmHolder(set),
			DeviceEvent.find({ deviceId, eventType: ARM_CONNECTION_EVENT })
				.select('_id success errorMessage eventData createdAt')
				.sort({ createdAt: -1 })
				.limit(ARM_LOG_LIMIT)
				.lean(),
			RobotArmDeletedRecording.find({ recoveredAt: null, expiresAt: { $gt: new Date() }, ...trashSet.filter })
				.select('_id name sizeBytes modified deletedBy deletedAt expiresAt')
				.sort({ deletedAt: -1 })
				.lean()
		]);

	// Preflight is the single definition of "reachable" for the log. safeActive()
	// is a second, independent reachability signal (different endpoint, different
	// timeout) that can disagree — that disagreement is surfaced in the session
	// bar, deliberately not blended into this log.
	const up = preflightResult.preflightError === null;
	const previous = (logRows[0] as ConnectionRow | undefined) ?? null;
	const written = await recordConnection(
		deviceId,
		robotArm.currentRoute(),
		up,
		preflightResult.preflight,
		preflightResult.preflightError,
		previous
	);
	const connectionLog = (written ? [written, ...logRows] : logRows) as ConnectionRow[];

	// "Last connected" and the base URL are no longer returned here: the ARM
	// CONNECTION panel moved to the Robot Arm layout, which derives them itself.

	return {
		active: activeResult.active,
		activeError: activeResult.activeError,
		piRecordings,
		dbDatasets: JSON.parse(JSON.stringify(dbDatasets)),
		deletedRecordings: JSON.parse(JSON.stringify(trash)),
		preflight: preflightResult.preflight,
		preflightError: preflightResult.preflightError,
		holder,
		currentUserId: locals.user._id,
		connectionLog: JSON.parse(JSON.stringify(connectionLog))
	};
};

// Pull optional provenance from formData. Frontend form may not have these
// fields yet — that's fine, they're optional all the way down.
function provenanceFromForm(data: FormData): {
	lot_id?: string;
	manufacturing_step?: string;
	recorded_during_run_id?: string;
} {
	const lot = data.get('lot_id')?.toString().trim();
	const step = data.get('manufacturing_step')?.toString().trim();
	const ref = data.get('recorded_during_run_id')?.toString().trim();
	return {
		lot_id: lot || undefined,
		manufacturing_step: step || undefined,
		recorded_during_run_id: ref || undefined
	};
}
function recordingMessage(err: unknown): string {
	const msg = (err as Error).message ?? 'unknown error';
	if (msg.includes('robot-arm 404') && msg.includes('Not Found')) {
		return 'The arm Pi does not have the recording trash endpoints yet - install recordings_admin.py on the Pi and restart the robot-arm service.';
	}
	return msg;
}

async function auditRecording(
	user: { _id: string; username: string },
	action: string,
	resourceId: string,
	details: Record<string, unknown>
) {
	await auditRow({
		tableName: 'robot_arm_deleted_recordings',
		recordId: resourceId,
		action,
		newData: { ...details, userId: user._id },
		changedBy: user.username
	});
}

export const actions: Actions = {
	// Move a recording from the Pi to the 30-day trash. Order matters: export
	// from the Pi, upload to R2, write the trash row, and only then delete on the
	// Pi. A failure at any earlier step leaves the recording where it was.
	deleteRecording: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const { set, arm: robotArm } = await pickedArm(cookies);
		const data = await request.formData();
		const name = data.get('name')?.toString();
		if (!name) return fail(400, { error: 'recording name is required' });
		await connectDB();

		// The live Pi's app.py has no module-level `state`, so its trash router
		// cannot see sessions. Enforce "not while a session runs" here instead.
		try {
			const { active } = await robotArm.getActive();
			if (active) {
				return fail(409, {
					error: `A ${active.kind} session is running. Stop it before deleting recordings.`
				});
			}
		} catch (err) {
			return fail(502, { error: `Cannot reach the arm: ${(err as Error).message}` });
		}

		let exported: RecordingExport;
		try {
			exported = await robotArm.exportRecording(name);
		} catch (err) {
			return fail(502, { error: `Could not read "${name}" from the Pi: ${recordingMessage(err)}` });
		}

		const id = generateId();
		const trashSet = await recordingTrashFor(set);
		const r2Key = trashSet.key(id);
		const payload = Buffer.from(JSON.stringify(exported), 'utf8');
		try {
			await uploadVerified(payload, r2Key, 'application/json');
		} catch (err) {
			return fail(502, {
				error: `Could not save a recovery copy of "${name}", so it was not deleted: ${(err as Error).message}`
			});
		}

		const now = new Date();
		const expiresAt = new Date(now.getTime() + RECORDING_TRASH_DAYS * 24 * 60 * 60 * 1000);
		const trashRow = {
			...trashSet.stamp,
			name,
			r2Key,
			sizeBytes: new TextEncoder().encode(exported.jsonl).byteLength,
			modified: data.get('modified')?.toString() || undefined,
			meta: exported.meta ?? null,
			deletedBy: { _id: locals.user._id, username: locals.user.username },
			deletedAt: now,
			expiresAt
		};

		if (onFloor()) {
			// Floor Write API (2026-12-11): never a delete, so the trash row is written only once the Pi
			// has deleted the recording: records.createDeletedRecording, a record of something done
			// (queued while offline). A failed Pi delete leaves no row to take back.
			try {
				await robotArm.deleteRecording(name);
			} catch (err) {
				const msg = (err as Error).message ?? '';
				return fail(msg.includes('robot-arm 409') ? 409 : 502, { error: `"${name}" was not deleted: ${recordingMessage(err)}` });
			}
			try {
				await floorWrite('records.createDeletedRecording', { data: { id, doc: trashRow } }, { queue: true });
			} catch (err) {
				return fail(502, { error: `"${name}" was deleted and its copy is in R2, but the trash row was not saved: ${(err as Error).message}` });
			}
			await auditRecording(locals.user, 'robot_arm.recording.delete', id, { name, r2Key, expiresAt: expiresAt.toISOString() });
			return { success: `"${name}" moved to the trash. It can be recovered until ${expiresAt.toLocaleDateString()}.` };
		}

		await RobotArmDeletedRecording.create({ _id: id, ...trashRow });

		try {
			await robotArm.deleteRecording(name);
		} catch (err) {
			// The Pi still has it, so the trash row would be a duplicate. Drop it;
			// the orphaned R2 object is harmless and tiny.
			await RobotArmDeletedRecording.deleteOne({ _id: id });
			const msg = (err as Error).message ?? '';
			return fail(msg.includes('robot-arm 409') ? 409 : 502, {
				error: `"${name}" was not deleted: ${recordingMessage(err)}`
			});
		}

		await auditRecording(locals.user, 'robot_arm.recording.delete', id, {
			name,
			r2Key,
			expiresAt: expiresAt.toISOString()
		});
		return {
			success: `"${name}" moved to the trash. It can be recovered until ${expiresAt.toLocaleDateString()}.`
		};
	},

	// Restore a trashed recording to the Pi. If the original name is taken, it
	// comes back as <name>-recovered (then -recovered-2, ...).
	recoverRecording: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const { set, arm: robotArm } = await pickedArm(cookies);
		const data = await request.formData();
		const id = data.get('id')?.toString();
		if (!id) return fail(400, { error: 'trash id is required' });
		await connectDB();

		const row = (await RobotArmDeletedRecording.findOne({ _id: id, ...(await recordingTrashFor(set)).filter }).lean()) as {
			_id: string;
			name: string;
			r2Key: string;
			recoveredAt: Date | null;
			expiresAt: Date;
		} | null;
		if (!row || row.recoveredAt || new Date(row.expiresAt) <= new Date()) {
			return fail(404, { error: 'That recording is no longer in the trash.' });
		}

		let exported: RecordingExport;
		try {
			const file = await downloadViaWorker(row.r2Key);
			exported = JSON.parse(file.toString('utf8'));
		} catch (err) {
			return fail(502, { error: `Could not load the recovery copy: ${(err as Error).message}` });
		}

		const stem = recordingStem(row.name);
		const candidates = [
			stem,
			`${stem}-recovered`,
			...[2, 3, 4, 5].map((n) => `${stem}-recovered-${n}`)
		];
		let restoredAs: string | null = null;
		for (const candidate of candidates) {
			try {
				await robotArm.restoreRecording({ ...exported, name: candidate });
				restoredAs = candidate;
				break;
			} catch (err) {
				if (((err as Error).message ?? '').includes('robot-arm 409')) continue;
				return fail(502, { error: `Could not restore "${row.name}": ${recordingMessage(err)}` });
			}
		}
		if (!restoredAs) {
			return fail(409, {
				error: `"${row.name}" and its -recovered names are all taken on the Pi. Rename or delete one first.`
			});
		}

		// On the floor: records.updateDeletedRecording (Floor Write API, 2026-12-11).
		try {
			await updateRecord('records.updateDeletedRecording', RobotArmDeletedRecording, id, {
				set: {
					recoveredAt: new Date(),
					recoveredBy: { _id: locals.user._id, username: locals.user.username },
					recoveredAs: restoredAs
				}
			});
		} catch (err) {
			if (!onFloor()) throw err;
			return fail(502, { error: `"${row.name}" is back on the Pi as "${restoredAs}", but the trash row was not updated: ${(err as Error).message}` });
		}
		await auditRecording(locals.user, 'robot_arm.recording.recover', id, {
			name: row.name,
			restoredAs
		});
		return {
			success:
				restoredAs === stem
					? `"${row.name}" recovered to the Pi.`
					: `"${row.name}" recovered to the Pi as "${restoredAs}" (the original name was taken).`
		};
	},

	startTeleop: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const { arm: robotArm } = await pickedArm(cookies);
		const data = await request.formData();
		const rate = parseInt(data.get('rate_hz')?.toString() || '30', 10);
		const dur = data.get('duration_s')?.toString();
		try {
			const result = await robotArm.startTeleop({
				rate_hz: rate,
				duration_s: dur ? parseFloat(dur) : undefined,
				triggered_by: { _id: locals.user._id, username: locals.user.username },
				...provenanceFromForm(data)
			});
			return { success: 'teleop started', runId: result.run_id };
		} catch (err) {
			return fail(409, { error: (err as Error).message });
		}
	},

	startRecord: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const { arm: robotArm } = await pickedArm(cookies);
		const data = await request.formData();
		const name = data.get('name')?.toString().trim();
		if (!name) return fail(400, { error: 'name is required' });
		const rate = parseInt(data.get('rate_hz')?.toString() || '30', 10);
		const dur = data.get('duration_s')?.toString();
		try {
			const result = await robotArm.startRecord({
				name,
				rate_hz: rate,
				duration_s: dur ? parseFloat(dur) : undefined,
				triggered_by: { _id: locals.user._id, username: locals.user.username },
				...provenanceFromForm(data)
			});
			return { success: `recording "${name}" started`, runId: result.run_id };
		} catch (err) {
			return fail(409, { error: (err as Error).message });
		}
	},

	startReplay: async ({ request, locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		const { arm: robotArm } = await pickedArm(cookies);
		const data = await request.formData();
		const source = data.get('source')?.toString().trim();
		if (!source) return fail(400, { error: 'source recording is required' });
		const loops = parseInt(data.get('loops')?.toString() || '1', 10);
		try {
			const result = await robotArm.startReplay({
				source,
				loops,
				triggered_by: { _id: locals.user._id, username: locals.user.username },
				...provenanceFromForm(data)
			});
			return { success: `replay started (${loops} loop${loops === 1 ? '' : 's'})`, runId: result.run_id };
		} catch (err) {
			return fail(409, { error: (err as Error).message });
		}
	},

	// ARM-01 §7.7: stop is available to ANY manufacturing:write user, including
	// one who does not hold the arm. Shared with the status card's Stop arm
	// (POST /api/robot-arm/stop) through stopArm().
	stop: async ({ locals, cookies }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(locals.user, 'manufacturing:write');
		try {
			const { set } = await pickedArm(cookies);
			const r = await stopArm({ _id: locals.user._id, username: locals.user.username }, set ?? undefined);
			return r.torqueOn ? { success: r.message } : { warning: r.message };
		} catch (err) {
			return fail(500, { error: (err as Error).message });
		}
	}
};
