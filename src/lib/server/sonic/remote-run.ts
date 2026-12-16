/**
 * Remote Sonic runs for unattended recording sessions (2026-12-09).
 *
 * A SONIC run normally starts when someone scans the SONIC- barcode on the unit.
 * With nobody at the bench, the recording laptop asks BIMS to start the same
 * assay's motion through the device's `run_screen` cloud function at level 2
 * ("assay motion"), one repetition, assay A78C7989:
 *
 *   run_screen("2,1,A78C7989")
 *
 * Firmware notes (screen/contract.ts): level 2 waits for the heater first, and on
 * v108+ it homes after every oscillation block, so the motion is the SONIC BCODE
 * plus those homes. The device publishes the level-2 result as a normal screen
 * session (run1_dur_s, run1_heat, ...), which records when the motion ran.
 *
 * `get_state` returns 0 while the unit is idle; the laptop polls it to know when
 * the run has finished and the recording can stop.
 *
 * Loading the assay: the device's `load_assay(<8-char id>)` publishes `load-assay`;
 * the cloud middleware answers with the BCODE, which the device CRC-checks and
 * caches under /assay/<id>. The function returns 0 at once (non-zero = bad id); the
 * download finishes seconds later and a failed one never replaces the cached copy.
 * Loads fail often on the first try (firmware Docs/LOAD_ASSAY_INVESTIGATION.md),
 * so callers retry: the laptop loads every unit at session start, and a run refused
 * with -3 (assay missing) requests a load and reports itself retryable.
 */
import { error } from '@sveltejs/kit';
import { Spu, AuditLog, generateId } from '$lib/server/db';
import { callFunction } from '$lib/server/particle';
import { appendSpuJournal } from '$lib/server/spu-journal';
import { SONIC_ASSAY_ID } from './timeline';

export const SONIC_RUN_ARG = `2,1,${SONIC_ASSAY_ID}`;
export const DEVICE_MODE_IDLE = 0;
export const AGENT_WHO = { _id: 'agent-api', username: 'agent-api' } as const;

export interface ResolvedSpu {
	_id: string;
	udi: string;
	deviceId: string | null;
}

/**
 * An SPU from a UDI, barcode, _id or unique UDI suffix ("0247"). Ambiguous or
 * unknown tokens are refused rather than guessed (same rule as mag-sweep).
 */
export async function resolveSpuToken(token: string): Promise<ResolvedSpu> {
	const t = token.trim();
	if (!t) throw error(400, 'spu is required');
	const pick = (s: any): ResolvedSpu => ({ _id: s._id, udi: s.udi, deviceId: s.particleLink?.particleDeviceId || null });
	const fields = '_id udi particleLink.particleDeviceId';
	const exact = (await Spu.findOne({ $or: [{ _id: t }, { udi: t }, { barcode: t }] }).select(fields).lean()) as any;
	if (exact) return pick(exact);
	const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const matches = (await Spu.find({ udi: { $regex: `${escaped}$` }, status: { $ne: 'retired' } }).select(fields).limit(5).lean()) as any[];
	if (matches.length === 1) return pick(matches[0]);
	if (matches.length > 1) throw error(409, `Ambiguous SPU "${t}": matches ${matches.map((m) => m.udi).join(', ')}`);
	throw error(404, `No SPU matches "${t}"`);
}

/** run_screen return values (firmware v102 contract). Null = queued. */
export function describeRunScreenReturn(v: number): string | null {
	if (v === -1) return 'busy (not idle)';
	if (v === -2) return 'a cartridge is inserted';
	if (v === -3) return 'the Sonic assay A78C7989 is not on the device';
	if (v === -4) return 'the unit rejected the arguments';
	if (v === -5) return 'an upload is still in flight';
	if (v < 0) return `run_screen returned ${v}`;
	return null;
}

export type StateResult =
	| { reachable: true; spuUdi: string; mode: number; idle: boolean }
	| { reachable: false; spuUdi: string; error: string };

/** The unit's device mode (0 = idle). Never throws for an unreachable unit. */
export async function sonicRunState(spu: ResolvedSpu): Promise<StateResult> {
	if (!spu.deviceId) return { reachable: false, spuUdi: spu.udi, error: 'no Particle device linked' };
	try {
		const r = await callFunction(spu.deviceId, 'get_state', '');
		const mode = Number(r?.return_value);
		return { reachable: true, spuUdi: spu.udi, mode, idle: mode === DEVICE_MODE_IDLE };
	} catch (err) {
		return { reachable: false, spuUdi: spu.udi, error: err instanceof Error ? err.message : String(err) };
	}
}

export type StartResult =
	| { queued: true; spuUdi: string; arg: string; requestedAt: string }
	| { queued: false; spuUdi: string; error: string; retryable: boolean };

/**
 * Start one Sonic run. Checks the unit is idle first; every attempt (started or
 * refused) leaves an AuditLog row and an SPU journal line.
 */
export async function startSonicRun(
	spu: ResolvedSpu,
	note: string | null,
	who: { _id: string; username: string } = AGENT_WHO
): Promise<StartResult> {
	const record = async (action: string, data: Record<string, unknown>, journal: string) => {
		try {
			await AuditLog.create({
				_id: generateId(),
				tableName: 'spus',
				recordId: spu._id,
				action,
				newData: { spuUdi: spu.udi, deviceId: spu.deviceId, arg: SONIC_RUN_ARG, note, ...data },
				changedBy: who.username,
				changedAt: new Date()
			});
			await appendSpuJournal(spu._id, journal, who, { source: 'validation', refLabel: 'Sonic fingerprint' });
		} catch {
			/* record keeping must not hide the outcome from the caller */
		}
	};
	const refuse = async (error: string, retryable: boolean): Promise<StartResult> => {
		await record('sonic_remote_run_failed', { error }, `Remote Sonic run NOT started: ${error}`);
		return { queued: false, spuUdi: spu.udi, error, retryable };
	};

	const state = await sonicRunState(spu);
	if (!state.reachable) return refuse(`could not reach the unit (${state.error})`, true);
	if (!state.idle) return refuse(`the unit is not idle (mode ${state.mode})`, true);

	let rv: number;
	try {
		rv = Number((await callFunction(spu.deviceId!, 'run_screen', SONIC_RUN_ARG)).return_value);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (/not found/i.test(msg)) return refuse('the unit has no run_screen function (needs firmware v102+)', false);
		return refuse(`could not reach the unit (${msg})`, true);
	}
	if (rv === -3) {
		const load = await requestSonicAssayLoad(spu);
		return refuse(`the Sonic assay was not on the device; ${load.requested ? 'load requested, retry in a minute' : `load failed: ${load.error}`}`, load.requested);
	}
	const why = describeRunScreenReturn(rv);
	if (why) return refuse(why, rv === -1 || rv === -5);

	const requestedAt = new Date().toISOString();
	await record(
		'sonic_remote_run_requested',
		{ requestedAt },
		`Remote Sonic run started (run_screen ${SONIC_RUN_ARG})${note ? `: ${note}` : ''}`
	);
	return { queued: true, spuUdi: spu.udi, arg: SONIC_RUN_ARG, requestedAt };
}

export type LoadResult = { requested: true; spuUdi: string; assayId: string } | { requested: false; spuUdi: string; error: string };

/** Ask the unit to download the Sonic assay (A78C7989) and cache it. Only while idle. */
export async function requestSonicAssayLoad(spu: ResolvedSpu): Promise<LoadResult> {
	const fail = async (error: string): Promise<LoadResult> => {
		try {
			await AuditLog.create({
				_id: generateId(),
				tableName: 'spus',
				recordId: spu._id,
				action: 'sonic_assay_load_failed',
				newData: { spuUdi: spu.udi, deviceId: spu.deviceId, assayId: SONIC_ASSAY_ID, error },
				changedBy: AGENT_WHO.username,
				changedAt: new Date()
			});
		} catch {
			/* keep the outcome */
		}
		return { requested: false, spuUdi: spu.udi, error };
	};
	const state = await sonicRunState(spu);
	if (!state.reachable) return fail(`could not reach the unit (${state.error})`);
	if (!state.idle) return fail(`the unit is not idle (mode ${state.mode})`);
	let rv: number;
	try {
		rv = Number((await callFunction(spu.deviceId!, 'load_assay', SONIC_ASSAY_ID)).return_value);
	} catch (err) {
		return fail(`load_assay call failed (${err instanceof Error ? err.message : String(err)})`);
	}
	if (rv !== 0) return fail(`load_assay returned ${rv}`);
	try {
		await AuditLog.create({
			_id: generateId(),
			tableName: 'spus',
			recordId: spu._id,
			action: 'sonic_assay_load_requested',
			newData: { spuUdi: spu.udi, deviceId: spu.deviceId, assayId: SONIC_ASSAY_ID },
			changedBy: AGENT_WHO.username,
			changedAt: new Date()
		});
		await appendSpuJournal(spu._id, `Sonic assay ${SONIC_ASSAY_ID} load requested (remote)`, AGENT_WHO, { source: 'validation', refLabel: 'Sonic fingerprint' });
	} catch {
		/* keep the outcome */
	}
	return { requested: true, spuUdi: spu.udi, assayId: SONIC_ASSAY_ID };
}
