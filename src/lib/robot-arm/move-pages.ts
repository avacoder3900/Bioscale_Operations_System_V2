/**
 * Movement Log in the browser (2026-12-10). Pure: no DB.
 *
 * The page loads the window's rows once, newest first, up to a cap per
 * device, and every Device / Type / Servo chip and Exact Type filters those
 * rows here with no server trip. moveMatches() is the row-by-row twin of
 * buildMoveQuery() ($lib/robot-arm/move-types), so a chip shows the same
 * rows the server query would have found.
 *
 * Totals and the Exact Type counts come from buckets: the window's rows
 * counted per device, kind, servo and the servos a row sets goals for.
 * A bucket goes through the same moveMatches(), so "Of Total" follows the
 * chips exactly without reading the rows.
 *
 * Load More pages each device on its own: a device's cursor is the oldest
 * `at` loaded for it plus the ids loaded at that instant. The list shows
 * rows only back to the newest of those cursors among the devices that can
 * show (the horizon), so a busy device's rows never seem to stop early.
 */
import { FIRE_KINDS } from './move-log';
import { MOVE_DEVICES, MOVE_GROUPS, deviceOn, groupOn, type MoveDevice, type MoveSelection } from './move-types';

/** Missing or unknown device = the arm, as the server query reads it. */
export function deviceOf(d: string | null | undefined): MoveDevice {
	return d === 'ot2' || d === 'link' || d === 'gpio' || d === 'video' ? d : 'arm';
}

/** What a row needs for the filter. goalKeys null = the row has no goals. */
export interface MoveFacts {
	device: MoveDevice;
	kind: string;
	servo: number | null;
	goalKeys: string[] | null;
}

export interface MoveRowLike {
	_id: string;
	at: string;
	device?: string | null;
	kind: string;
	servo?: number | null;
	goals?: Record<string, unknown> | null;
}

export const factsOf = (r: Omit<MoveRowLike, '_id' | 'at'>): MoveFacts => ({
	device: deviceOf(r.device),
	kind: r.kind,
	servo: r.servo ?? null,
	goalKeys: r.goals == null ? null : typeof r.goals === 'object' && !Array.isArray(r.goals) ? Object.keys(r.goals) : []
});

/** Does one row show under the chips and the exact type? Same rules as buildMoveQuery. */
export function moveMatches(sel: MoveSelection, kind: string | null, f: MoveFacts, fireKinds: ReadonlySet<string> = FIRE_KINDS): boolean {
	if (!deviceOn(sel, f.device)) return false;
	if (kind) {
		if (f.kind !== kind) return false;
	} else {
		const mine = MOVE_GROUPS.filter((g) => g.device === f.device);
		const on = mine.filter((g) => groupOn(sel, g.id));
		if (!on.length) return false;
		if (on.length < mine.length) {
			const ok = on.some((g) => !g.kinds.length)
				? !mine.filter((g) => !on.includes(g)).some((g) => g.kinds.includes(f.kind))
				: on.some((g) => g.kinds.includes(f.kind));
			if (!ok) return false;
		}
	}
	if (f.device === 'arm' && sel.servos) {
		const s = sel.servos;
		if (!s.length) return false;
		if (f.servo != null && s.includes(f.servo)) return true;
		if (f.goalKeys && s.some((x) => f.goalKeys!.includes(String(x)))) return true;
		return f.servo == null && f.goalKeys == null && !fireKinds.has(f.kind);
	}
	return true;
}

/** The rows that show, in the order given. */
export function filterMoves<T extends MoveRowLike>(rows: T[], sel: MoveSelection, kind: string | null): T[] {
	return rows.filter((r) => moveMatches(sel, kind, factsOf(r)));
}

/** The window's rows counted per device, kind, servo and goal servos. */
export interface MoveBucket extends MoveFacts {
	count: number;
}

/** How many rows in the window show under the chips. */
export function countMatching(buckets: MoveBucket[], sel: MoveSelection, kind: string | null): number {
	return buckets.reduce((n, b) => (moveMatches(sel, kind, b) ? n + b.count : n), 0);
}

/** Per device and kind, the rows that show under the chips (the Exact Type menu). */
export function kindCounts(buckets: MoveBucket[], sel: MoveSelection): { device: MoveDevice; kind: string; count: number }[] {
	const m = new Map<string, { device: MoveDevice; kind: string; count: number }>();
	for (const b of buckets) {
		if (!moveMatches(sel, null, b)) continue;
		const key = `${b.device}|${b.kind}`;
		const cur = m.get(key);
		if (cur) cur.count += b.count;
		else m.set(key, { device: b.device, kind: b.kind, count: b.count });
	}
	return [...m.values()];
}

/** Devices with any row in the window that shows under the chips. */
export function devicesShowing(buckets: MoveBucket[], sel: MoveSelection, kind: string | null): Set<MoveDevice> {
	return new Set(buckets.filter((b) => b.count > 0 && moveMatches(sel, kind, b)).map((b) => b.device));
}

/** One device's place in the loaded rows. */
export interface DevicePage {
	device: MoveDevice;
	/** The oldest `at` loaded for the device (ISO), null when none. */
	oldestAt: string | null;
	/** The ids loaded at exactly oldestAt. */
	ids: string[];
	/** Older rows of the device are left in the window. */
	more: boolean;
}

/** A device's page from its rows, newest first. */
export function pageOf(device: MoveDevice, rows: { _id: string; at: string }[], more: boolean): DevicePage {
	const last = rows[rows.length - 1];
	if (!last) return { device, oldestAt: null, ids: [], more: false };
	const t = new Date(last.at).getTime();
	return { device, oldestAt: last.at, ids: rows.filter((r) => new Date(r.at).getTime() === t).map((r) => r._id), more };
}

/** The oldest instant every showing device is loaded back to; null = all loaded. */
export function horizon(pages: DevicePage[], showing: Set<MoveDevice>): number | null {
	let h: number | null = null;
	for (const p of pages) {
		if (!p.more || !p.oldestAt || !showing.has(p.device)) continue;
		const t = new Date(p.oldestAt).getTime();
		if (h === null || t > h) h = t;
	}
	return h;
}

/** The rows the list shows: filtered, and none older than the horizon. */
export function visibleMoves<T extends MoveRowLike>(rows: T[], sel: MoveSelection, kind: string | null, pages: DevicePage[], showing: Set<MoveDevice>): T[] {
	const h = horizon(pages, showing);
	return filterMoves(rows, sel, kind).filter((r) => h === null || new Date(r.at).getTime() >= h);
}

/** Old rows plus a newer page, newest first, each id once. */
export function mergeMoves<T extends MoveRowLike>(a: T[], b: T[]): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const r of [...a, ...b]) {
		if (seen.has(r._id)) continue;
		seen.add(r._id);
		out.push(r);
	}
	return out.sort((x, y) => new Date(y.at).getTime() - new Date(x.at).getTime());
}

/** A page's newer pages replace its old ones, per device. */
export function mergePages(old: DevicePage[], next: DevicePage[]): DevicePage[] {
	return old.map((p) => {
		const n = next.find((x) => x.device === p.device);
		if (!n) return p;
		// A device with nothing older keeps its cursor; it is done.
		return n.oldestAt ? n : { ...p, more: false };
	});
}

/* Load More cursors: ?c=<JSON [{ d, at, ids }]>, one per device with more. */

export interface MoveCursor {
	device: MoveDevice;
	at: Date;
	ids: string[];
}

const MAX_IDS = 200;

/** The cursors to send for Load More: every device with older rows left. */
export function encodeCursors(pages: DevicePage[]): string {
	return JSON.stringify(pages.filter((p) => p.more && p.oldestAt).map((p) => ({ d: p.device, at: p.oldestAt, ids: p.ids.slice(0, MAX_IDS) })));
}

/** The cursors a Load More asks for; junk is dropped, never throws. One per device. */
export function parseCursors(raw: string | null | undefined): MoveCursor[] {
	if (!raw || raw.length > 20_000) return [];
	let list: unknown;
	try {
		list = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(list)) return [];
	const out: MoveCursor[] = [];
	for (const x of list) {
		if (!x || typeof x !== 'object') continue;
		const o = x as { d?: unknown; at?: unknown; ids?: unknown };
		if (typeof o.d !== 'string' || !(MOVE_DEVICES as string[]).includes(o.d)) continue;
		if (out.some((c) => c.device === o.d)) continue;
		if (typeof o.at !== 'string') continue;
		const at = new Date(o.at);
		if (isNaN(at.getTime())) continue;
		const ids = Array.isArray(o.ids) ? o.ids.filter((i): i is string => typeof i === 'string' && i.length > 0 && i.length <= 64).slice(0, MAX_IDS) : [];
		out.push({ device: o.d as MoveDevice, at, ids });
	}
	return out;
}

/** Mongo condition for the rows older than a cursor: at or before it, minus the ids already loaded at it. */
export function cursorQuery(c: MoveCursor): Record<string, unknown> {
	return c.ids.length ? { at: { $lte: c.at }, _id: { $nin: c.ids } } : { at: { $lt: c.at } };
}

/** Per-device cap from the Newest box: a whole number from 1 to 5000, 100 when unset; 'all' = no cap. */
export function parseCap(n: string | null | undefined, fallback = 100): number | 'all' {
	if (n === 'all') return 'all';
	const v = Number(n);
	return Number.isInteger(v) && v >= 1 ? Math.min(v, 5000) : fallback;
}

/* Auto Load More (2026-12-10): when chips thin the list below the Newest number, fetch older rows without a click. */

/** Automatic fetches allowed per filter change. */
export const AUTO_MORE_MAX = 10;

export interface AutoMoreInput {
	/** Rows the list shows now. */
	shown: number;
	/** The Newest number; 'all' never auto-loads. */
	want: number | 'all';
	canLoadMore: boolean;
	loading: boolean;
	/** The last fetch failed: never retry it in a loop. */
	error: boolean;
	/** Automatic fetches since the filter last changed. */
	runs: number;
	/** Rows shown before the last automatic fetch; null = none yet. */
	before: number | null;
}

/** Should the page fetch older rows by itself now? */
export function shouldAutoLoad(o: AutoMoreInput): boolean {
	if (o.want === 'all' || o.shown >= o.want) return false;
	if (!o.canLoadMore || o.loading || o.error) return false;
	if (o.runs >= AUTO_MORE_MAX) return false;
	// The last automatic fetch added nothing to the list: stop.
	if (o.before !== null && o.shown <= o.before) return false;
	return true;
}
