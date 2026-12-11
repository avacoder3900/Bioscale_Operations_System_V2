/**
 * Reads the arm Pi's video and heat log into the Movement Log (2026-12-03) —
 * see $lib/robot-arm/video-events for the rows.
 *
 * syncVideoEvents() asks the Pi for every event since the newest one already
 * logged (GET /cameras/video/events?since=) and writes each as a device
 * 'video' row. A Pi stream row takes its user and page from the browser's
 * Viewer Start row with the same client id. Called when the Movement Log
 * reads and when a viewer's video ends. At most one read per few seconds per
 * server; a Pi without the route, or one that does not answer, costs the
 * caller nothing. Never throws.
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
import { PI_VIDEO_ROW_KINDS, piVideoRow, type PiVideoEventsReply, type ViewerRef, type VideoRowDoc } from '$lib/robot-arm/video-events';

export interface VideoSyncResult {
	ok: boolean;
	rows: number;
	error: string | null;
	skipped?: boolean;
}

const MIN_GAP_MS = 4000;
const OVERLAP_MS = 5000;

/** The last read per Set (key: set id, 'default' when left out). */
const lastRuns = new Map<string, { at: number; result: Promise<VideoSyncResult> }>();

async function cursor(set: RobotArmSetLike | null | undefined): Promise<string | null> {
	const row = (await RobotArmMove.findOne(andFilter({ device: 'video', kind: { $in: PI_VIDEO_ROW_KINDS } }, setMoveFilter(set)))
		.sort({ at: -1 })
		.select('at')
		.lean()) as { at?: Date } | null;
	return row?.at ? new Date(new Date(row.at).getTime() - OVERLAP_MS).toISOString() : null;
}

async function run(timeoutMs: number, set: RobotArmSetLike | null | undefined): Promise<VideoSyncResult> {
	if (process.env.VITEST) return { ok: true, rows: 0, error: null };
	try {
		await connectDB();
		const since = await cursor(set);
		const r = await armClientFor(set).fetchRaw(`/cameras/video/events?limit=3000${since ? `&since=${encodeURIComponent(since)}` : ''}`, { timeoutMs });
		if (r.status === 404 || r.status === 501) return { ok: false, rows: 0, error: 'The Pi has no video log yet' };
		if (!r.ok) return { ok: false, rows: 0, error: `Pi answered ${r.status}` };
		const reply = JSON.parse(r.text) as PiVideoEventsReply;
		const events = Array.isArray(reply.events) ? reply.events : [];

		const clients = [...new Set(events.map((e) => e.client).filter((c): c is string => !!c))];
		const viewers = new Map<string, ViewerRef>();
		if (clients.length) {
			const rows = (await RobotArmMove.find({ device: 'video', kind: 'video_view_start', 'detail.client': { $in: clients } })
				.select('from movedBy detail.client')
				.lean()) as { from?: string; movedBy?: ViewerRef['movedBy']; detail?: { client?: string } }[];
			for (const v of rows) if (v.detail?.client) viewers.set(v.detail.client, { client: v.detail.client, from: v.from, movedBy: v.movedBy });
		}
		const docs: VideoRowDoc[] = [];
		for (const e of events) {
			const row = piVideoRow(e, e.client ? (viewers.get(e.client) ?? null) : null);
			if (row) docs.push(row);
		}
		const stamp = setIdStamp(set);
		const rows = docs.length ? await insertOt2Docs(docs.map((d) => ({ ...d, ...stamp }))) : 0;
		return { ok: true, rows, error: null };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, rows: 0, error: /404/.test(msg) ? 'The Pi has no video log yet' : msg.slice(0, 200) };
	}
}

/**
 * Read the Pi's new video events into the log. A call within a few seconds of
 * the last for the same Set shares its result. `set` left out = the default
 * Set's Pi, every video row as the cursor.
 */
export function syncVideoEvents(o: { timeoutMs?: number; force?: boolean; set?: RobotArmSetLike | null } = {}): Promise<VideoSyncResult> {
	const now = Date.now();
	const key = o.set === undefined ? 'default' : (o.set?._id ?? 'none');
	const last = lastRuns.get(key);
	if (!o.force && last && now - last.at < MIN_GAP_MS) return last.result.then((r) => ({ ...r, skipped: true }));
	const result = run(o.timeoutMs ?? 4000, o.set);
	lastRuns.set(key, { at: now, result });
	return result;
}
