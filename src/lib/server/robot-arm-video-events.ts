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
 */
import { connectDB } from './db/connection';
import { RobotArmMove } from './db/models';
import { insertOt2Docs } from './ot2-move-log';
import { robotArmFetchRaw } from './robot-arm-client';
import { PI_VIDEO_ROW_KINDS, piVideoRow, type PiVideoEventsReply, type ViewerRef, type VideoRowDoc } from '$lib/robot-arm/video-events';

export interface VideoSyncResult {
	ok: boolean;
	rows: number;
	error: string | null;
	skipped?: boolean;
}

const MIN_GAP_MS = 4000;
const OVERLAP_MS = 5000;

let lastRun: { at: number; result: Promise<VideoSyncResult> } | null = null;

async function cursor(): Promise<string | null> {
	const row = (await RobotArmMove.findOne({ device: 'video', kind: { $in: PI_VIDEO_ROW_KINDS } })
		.sort({ at: -1 })
		.select('at')
		.lean()) as { at?: Date } | null;
	return row?.at ? new Date(new Date(row.at).getTime() - OVERLAP_MS).toISOString() : null;
}

async function run(timeoutMs: number): Promise<VideoSyncResult> {
	if (process.env.VITEST) return { ok: true, rows: 0, error: null };
	try {
		await connectDB();
		const since = await cursor();
		const r = await robotArmFetchRaw(`/cameras/video/events?limit=3000${since ? `&since=${encodeURIComponent(since)}` : ''}`, { timeoutMs });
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
		const rows = docs.length ? await insertOt2Docs(docs) : 0;
		return { ok: true, rows, error: null };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, rows: 0, error: /404/.test(msg) ? 'The Pi has no video log yet' : msg.slice(0, 200) };
	}
}

/** Read the Pi's new video events into the log. A call within a few seconds of the last shares its result. */
export function syncVideoEvents(o: { timeoutMs?: number; force?: boolean } = {}): Promise<VideoSyncResult> {
	const now = Date.now();
	if (!o.force && lastRun && now - lastRun.at < MIN_GAP_MS) return lastRun.result.then((r) => ({ ...r, skipped: true }));
	const result = run(o.timeoutMs ?? 4000);
	lastRun = { at: now, result };
	return result;
}
