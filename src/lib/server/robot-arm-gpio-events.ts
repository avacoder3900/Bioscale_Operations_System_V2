/**
 * Reads the arm Pi's GPIO pin changes into the Movement Log (2026-11-24) — see
 * $lib/robot-arm/gpio-events for the rows.
 *
 * syncGpioEvents() asks the Pi for every change since the newest one already
 * logged (GET /gpio/events?since=), writes each as a device 'gpio' row, and
 * writes a warning row for a pin that reads high with no "on" to explain it.
 * Called when the Movement Log or a Trapdoor Solenoids card reads, and when a
 * wax-fill loop ends. At most one read per few seconds per server; a Pi
 * without the route, or one that does not answer, costs the caller nothing.
 * Never throws.
 *
 * Per Robot Arm Set (2026-12-10): given a Set, it reads that Set's Pi, takes
 * its cursor from that Set's rows and stamps the rows with its setId; left
 * out, the default Set's Pi as before.
 */
import { connectDB } from './db/connection';
import { RobotArmMove } from './db/models';
import { insertOt2Docs } from './ot2-move-log';
import { armClientFor } from './robot-arm-client';
import type { RobotArmSetLike } from './robot-arm-set';
import { andFilter, setIdStamp, setMoveFilter } from './robot-arm-set-logs';
import { FIRE_KINDS } from '$lib/robot-arm/move-log';
import {
	GPIO_EVENT_KINDS,
	gpioEventRow,
	gpioWarningRow,
	gpioWarnings,
	matchBimsPulse,
	type FireRowRef,
	type GpioRowDoc,
	type PiGpioEventsReply
} from '$lib/robot-arm/gpio-events';

export interface GpioSyncResult {
	ok: boolean;
	/** Rows written this time (events and warnings). */
	rows: number;
	warnings: string[];
	error: string | null;
	/** True when a read inside the last few seconds made this one unnecessary. */
	skipped?: boolean;
}

const MIN_GAP_MS = 4000;
/** Read back this far before the newest logged event: the _id stops doubles, and a late write is not missed. */
const OVERLAP_MS = 5000;

/** The last read per Set (key: set id, 'default' when left out). */
const lastRuns = new Map<string, { at: number; result: Promise<GpioSyncResult> }>();

/** The newest Pi event already in the log, as the Pi's since= wants it. */
async function cursor(set: RobotArmSetLike | null | undefined): Promise<string | null> {
	const row = (await RobotArmMove.findOne(andFilter({ device: 'gpio', kind: { $in: [...GPIO_EVENT_KINDS] } }, setMoveFilter(set)))
		.sort({ at: -1 })
		.select('at')
		.lean()) as { at?: Date } | null;
	return row?.at ? new Date(new Date(row.at).getTime() - OVERLAP_MS).toISOString() : null;
}

async function run(timeoutMs: number, set: RobotArmSetLike | null | undefined): Promise<GpioSyncResult> {
	if (process.env.VITEST) return { ok: true, rows: 0, warnings: [], error: null };
	try {
		await connectDB();
		const since = await cursor(set);
		const r = await armClientFor(set).fetchRaw(`/gpio/events?limit=2000${since ? `&since=${encodeURIComponent(since)}` : ''}`, { timeoutMs });
		if (r.status === 404 || r.status === 501) return { ok: false, rows: 0, warnings: [], error: 'The Pi has no GPIO event log yet' };
		if (!r.ok) return { ok: false, rows: 0, warnings: [], error: `Pi answered ${r.status}` };
		const reply = JSON.parse(r.text) as PiGpioEventsReply;
		const events = Array.isArray(reply.events) ? reply.events : [];

		// Who sent each BIMS pulse: the Movement Log's own fire row for it.
		let fireRows: FireRowRef[] = [];
		const pulses = events.filter((e) => e.source === 'bims-pulse');
		if (pulses.length) {
			const times = pulses.map((e) => new Date(e.at).getTime()).filter(Number.isFinite);
			fireRows = (await RobotArmMove.find(
				andFilter(
					{
						device: { $nin: ['ot2', 'link', 'gpio'] },
						kind: { $in: [...FIRE_KINDS] },
						at: { $gte: new Date(Math.min(...times) - 10_000), $lte: new Date(Math.max(...times) + 3000) }
					},
					setMoveFilter(set)
				)
			)
				.select('at what from movedBy')
				.lean()) as FireRowRef[];
		}
		const docs: GpioRowDoc[] = [];
		for (const e of events) {
			const m = matchBimsPulse(e, fireRows);
			const row = gpioEventRow(e, m ? { from: m.from ?? null, movedBy: m.movedBy ?? null } : {});
			if (row) docs.push(row);
		}
		const warnings = gpioWarnings(reply);
		const at = reply.now ? new Date(reply.now) : new Date();
		for (const w of warnings) docs.push(gpioWarningRow(w, at, reply.boot_id));
		const stamp = setIdStamp(set);
		const rows = docs.length ? await insertOt2Docs(docs.map((d) => ({ ...d, ...stamp }))) : 0;
		return { ok: true, rows, warnings: warnings.map((w) => w.line), error: null };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, rows: 0, warnings: [], error: /robot-arm 404|404/.test(msg) ? 'The Pi has no GPIO event log yet' : msg.slice(0, 200) };
	}
}

/**
 * Read the Pi's new pin changes into the log. A call within a few seconds of
 * the last for the same Set shares its result. `set` left out = the default
 * Set's Pi, every gpio row as the cursor.
 */
export function syncGpioEvents(o: { timeoutMs?: number; force?: boolean; set?: RobotArmSetLike | null } = {}): Promise<GpioSyncResult> {
	const now = Date.now();
	const key = o.set === undefined ? 'default' : (o.set?._id ?? 'none');
	const last = lastRuns.get(key);
	if (!o.force && last && now - last.at < MIN_GAP_MS) return last.result.then((r) => ({ ...r, skipped: true }));
	const result = run(o.timeoutMs ?? 4000, o.set);
	lastRuns.set(key, { at: now, result });
	return result;
}
