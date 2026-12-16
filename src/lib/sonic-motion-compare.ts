/**
 * Sonic motion compare (2026-12-16): pure helpers behind MotionTimingCompare and HoldHumCompare.
 *
 * What is compared, and why:
 *   - motion timing (group lengths and the quiet gaps between them) repeats to about 0.1 s on one
 *     SPU, so differences against a reference recording are the meaningful numbers;
 *   - the hold hum is compared only as relDb (each pause relative to its own recording's mean),
 *     because absolute loudness follows microphone placement.
 * Groups line up across recordings by group id; hums line up by the pause they sit in, keyed by
 * the id of the last matched group that ended before the hum started. Nothing here is a verdict.
 */
import type { HoldHum, MotionAnalysis, MotionGroup } from '$lib/sonic-motion';

export interface MotionCompareRecording {
	id: string;
	label: string;
	spuUdi: string | null;
	recordedAt: string | null;
	motion: MotionAnalysis;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Recordings that carry a motion analysis (defensive: runtime data may hold null). */
export function usableRecordings(recordings: MotionCompareRecording[] | null | undefined): MotionCompareRecording[] {
	return (recordings ?? []).filter((r) => r && r.motion && typeof r.motion === 'object');
}

/** The reference recording: the one with `againstId`, else the first one. */
export function pickReference(recordings: MotionCompareRecording[], againstId: string | null | undefined): MotionCompareRecording | null {
	return recordings.find((r) => r.id === againstId) ?? recordings[0] ?? null;
}

/** Median of the finite numbers; null when there are none. */
export function median(values: (number | null | undefined)[]): number | null {
	const xs = values.map(num).filter((v): v is number => v != null).sort((a, b) => a - b);
	if (!xs.length) return null;
	const m = xs.length >> 1;
	return xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2;
}

/** Pearson correlation over paired finite values; null with fewer than 3 pairs or no spread. */
export function pearson(xs: (number | null)[], ys: (number | null)[]): number | null {
	const pairs: [number, number][] = [];
	for (let i = 0; i < Math.min(xs.length, ys.length); i++) {
		const a = num(xs[i]);
		const b = num(ys[i]);
		if (a != null && b != null) pairs.push([a, b]);
	}
	if (pairs.length < 3) return null;
	const mx = pairs.reduce((s, p) => s + p[0], 0) / pairs.length;
	const my = pairs.reduce((s, p) => s + p[1], 0) / pairs.length;
	let sxy = 0;
	let sxx = 0;
	let syy = 0;
	for (const [a, b] of pairs) {
		sxy += (a - mx) * (b - my);
		sxx += (a - mx) ** 2;
		syy += (b - my) ** 2;
	}
	if (sxx <= 0 || syy <= 0) return null;
	return Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy)));
}

/** A group's measured length, or null when it was not matched. */
export function groupLength(g: MotionGroup | null | undefined): number | null {
	if (!g || !g.matched) return null;
	const d = num(g.durationS);
	if (d != null) return d;
	const t0 = num(g.t0);
	const t1 = num(g.t1);
	return t0 != null && t1 != null ? t1 - t0 : null;
}

/** Groups by id. */
export function groupsById(motion: MotionAnalysis | null | undefined): Map<number, MotionGroup> {
	const out = new Map<number, MotionGroup>();
	for (const g of motion?.groups ?? []) if (g && Number.isFinite(g.id)) out.set(g.id, g);
	return out;
}

// ── motion timing ────────────────────────────────────────────────────────────────────────

export interface TimingCell {
	recordingId: string;
	/** True when this recording's motion has a group with this id. */
	present: boolean;
	matched: boolean;
	lengthS: number | null;
	gapBeforeS: number | null;
	unheard: string | null;
	/** lengthS minus the reference's lengthS; null when either is unmatched, and for the reference itself. */
	diffS: number | null;
}

export interface TimingRow {
	id: number;
	label: string;
	expectedS: number | null;
	/** One cell per recording, in the recordings' order. */
	cells: TimingCell[];
}

/** Rows = every group id seen in any recording, in id order; differences are this-minus-reference. */
export function alignGroups(recordings: MotionCompareRecording[], againstId: string | null | undefined): TimingRow[] {
	const recs = usableRecordings(recordings);
	const ref = pickReference(recs, againstId);
	if (!ref) return [];
	const maps = recs.map((r) => groupsById(r.motion));
	const refMap = groupsById(ref.motion);
	const ids = [...new Set(maps.flatMap((m) => [...m.keys()]))].sort((a, b) => a - b);
	return ids.map((id) => {
		const first = refMap.get(id) ?? maps.find((m) => m.has(id))?.get(id) ?? null;
		const refLen = groupLength(refMap.get(id));
		const cells = recs.map((r, i): TimingCell => {
			const g = maps[i].get(id) ?? null;
			const len = groupLength(g);
			return {
				recordingId: r.id,
				present: g != null,
				matched: !!g?.matched,
				lengthS: len,
				gapBeforeS: g?.matched ? num(g.gapBeforeS) : null,
				unheard: g && !g.matched ? (g.unheard ?? null) : null,
				diffS: r.id !== ref.id && len != null && refLen != null ? len - refLen : null
			};
		});
		return { id, label: first?.label || `Group ${id}`, expectedS: num(first?.expectedS), cells };
	});
}

export interface TimingSummary {
	recordingId: string;
	matched: number;
	of: number;
	/** Groups matched in both this recording and the reference. */
	shared: number;
	/** Median |length difference| from the reference over shared groups; null for the reference or none shared. */
	medianAbsDiffS: number | null;
}

export function timingSummaries(recordings: MotionCompareRecording[], againstId: string | null | undefined): TimingSummary[] {
	const recs = usableRecordings(recordings);
	const ref = pickReference(recs, againstId);
	if (!ref) return [];
	const rows = alignGroups(recs, ref.id);
	return recs.map((r, i) => {
		const diffs = rows.map((row) => row.cells[i].diffS).filter((d): d is number => d != null);
		const m = r.motion.matched;
		return {
			recordingId: r.id,
			matched: num(m?.groups) ?? (r.motion.groups ?? []).filter((g) => g?.matched).length,
			of: num(m?.of) ?? (r.motion.groups ?? []).length,
			shared: r.id === ref.id ? rows.filter((row) => row.cells[i].lengthS != null).length : diffs.length,
			medianAbsDiffS: r.id === ref.id ? null : median(diffs.map(Math.abs))
		};
	});
}

/** Recordings with at least one matched group. */
export function hasMotionTiming(r: MotionCompareRecording): boolean {
	return (r.motion?.groups ?? []).some((g) => groupLength(g) != null);
}

// ── hold hum by pause ────────────────────────────────────────────────────────────────────

/** The pause a hum sits in: the id of the last matched group whose t1 <= hum.t0 (null before the first group). */
export function pauseKeyForHum(groups: MotionGroup[] | null | undefined, hum: Pick<HoldHum, 't0'>): number | null {
	const t = num(hum?.t0);
	if (t == null) return null;
	let best: MotionGroup | null = null;
	for (const g of groups ?? []) {
		const t1 = num(g?.t1);
		if (!g?.matched || t1 == null || t1 > t + 1e-6) continue;
		if (!best || t1 > (best.t1 as number) || (t1 === best.t1 && g.id > best.id)) best = g;
	}
	return best ? best.id : null;
}

/** relDb per pause key (mean when two hums fall in one pause). */
export function holdHumByPause(motion: MotionAnalysis | null | undefined): Map<number, number> {
	const sums = new Map<number, { s: number; n: number }>();
	for (const h of motion?.holdHum ?? []) {
		const v = num(h?.relDb);
		if (v == null) continue;
		const k = pauseKeyForHum(motion?.groups, h);
		if (k == null) continue;
		const e = sums.get(k) ?? { s: 0, n: 0 };
		e.s += v;
		e.n += 1;
		sums.set(k, e);
	}
	return new Map([...sums].map(([k, e]) => [k, e.s / e.n]));
}

export interface PauseCell {
	recordingId: string;
	relDb: number | null;
	/** relDb minus the reference's relDb; null when either is missing, and for the reference itself. */
	diffDb: number | null;
}

export interface PauseRow {
	/** The group the pause follows. */
	afterGroupId: number;
	label: string;
	cells: PauseCell[];
}

/** Rows = every pause key seen in any recording, in group id order. */
export function alignHoldHum(recordings: MotionCompareRecording[], againstId: string | null | undefined): PauseRow[] {
	const recs = usableRecordings(recordings);
	const ref = pickReference(recs, againstId);
	if (!ref) return [];
	const maps = recs.map((r) => holdHumByPause(r.motion));
	const refMap = holdHumByPause(ref.motion);
	const refGroups = groupsById(ref.motion);
	const keys = [...new Set(maps.flatMap((m) => [...m.keys()]))].sort((a, b) => a - b);
	return keys.map((k) => {
		const g = refGroups.get(k) ?? recs.map((r) => groupsById(r.motion).get(k)).find(Boolean) ?? null;
		const refV = refMap.get(k) ?? null;
		return {
			afterGroupId: k,
			label: `After ${g?.label || `Group ${k}`}`,
			cells: recs.map((r, i) => {
				const v = maps[i].get(k) ?? null;
				return { recordingId: r.id, relDb: v, diffDb: r.id !== ref.id && v != null && refV != null ? v - refV : null };
			})
		};
	});
}

export interface PatternSummary {
	recordingId: string;
	/** Pauses with a hum in both this recording and the reference. */
	shared: number;
	/** Pearson r of relDb against the reference over shared pauses; null for the reference or too few pauses. */
	r: number | null;
}

export function patternMatches(recordings: MotionCompareRecording[], againstId: string | null | undefined): PatternSummary[] {
	const recs = usableRecordings(recordings);
	const ref = pickReference(recs, againstId);
	if (!ref) return [];
	const rows = alignHoldHum(recs, ref.id);
	const ri = recs.findIndex((r) => r.id === ref.id);
	return recs.map((r, i) => {
		const xs = rows.map((row) => row.cells[i].relDb);
		const ys = rows.map((row) => row.cells[ri].relDb);
		const shared = xs.filter((x, j) => x != null && ys[j] != null).length;
		return { recordingId: r.id, shared, r: r.id === ref.id ? null : pearson(xs, ys) };
	});
}

// ── chart helpers ────────────────────────────────────────────────────────────────────────

/** Round tick values covering [min, max], about `count` of them. Always includes 0 when the range spans it. */
export function niceTicks(min: number, max: number, count = 5): number[] {
	if (!Number.isFinite(min) || !Number.isFinite(max)) return [0];
	if (min === max) {
		const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.5 : 1;
		min -= pad;
		max += pad;
	}
	if (min > max) [min, max] = [max, min];
	const raw = (max - min) / Math.max(1, count);
	const mag = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((s) => s >= raw) ?? 10 * mag;
	const lo = Math.floor(min / step);
	const hi = Math.ceil(max / step);
	const out: number[] = [];
	for (let i = lo; i <= hi; i++) out.push(i === 0 ? 0 : +(i * step).toPrecision(12));
	return out;
}

/** SVG path through points, breaking at nulls. */
export function linePath(points: ({ x: number; y: number } | null)[]): string {
	let d = '';
	let pen = false;
	for (const p of points) {
		if (!p) {
			pen = false;
			continue;
		}
		d += `${pen ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`;
		pen = true;
	}
	return d;
}

/** Signed number with a fixed number of decimals ("+0.05", "−0.10", "0.00"). */
export function signed(v: number | null | undefined, digits = 2): string {
	const x = num(v);
	if (x == null) return '—';
	const s = x.toFixed(digits);
	if (Number(s) === 0) return (0).toFixed(digits);
	return x > 0 ? `+${s}` : `−${s.slice(1)}`;
}

export function fixed(v: number | null | undefined, digits = 2): string {
	const x = num(v);
	return x == null ? '—' : x.toFixed(digits);
}
