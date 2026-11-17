/**
 * Wall-clock time for every line of a firmware log upload (pure; no DB).
 *
 * A device_logs document carries lines stamped with millis() since boot, and one server time
 * (uploadedAt). The old rule was "the newest line was written at uploadedAt, everything else
 * counts back from the largest ms in the upload". That is right only when the upload holds a
 * single boot. Half of the monitor-mode uploads audited on 2026-11-16 held two or three boots
 * (the tail of the previous session, then the new one), and in those the largest ms belongs to
 * the OLD boot, so lines landed up to two hours — on older data, days — away from the events
 * they belong with.
 *
 * Here the upload is cut into segments wherever ms drops (a reboot), and each segment gets its
 * own origin (the wall-clock time of ms = 0 for that boot):
 *   1. last segment        -> uploadedAt - its largest ms            (measured: within ~2 s),
 *                             or the device clock when the upload was plainly held up
 *   2. has a "Time: <ISO>" -> the device's own clock at session start (within ~1 s)
 *   3. continues the boot of the previous upload -> that upload's origin
 *   4. none of the above   -> packed just before the next segment, marked approximate
 */

export interface RawLogLine {
	ms?: number | null;
	message?: string | null;
}

export interface AnchoredLine {
	ms: number;
	message: string;
	at: number; // epoch ms
	segment: number; // 0-based boot segment inside the upload
	approx: boolean; // true when rule 4 placed it
}

/** What the next upload needs to know about this one (rule 3). */
export interface AnchorCarry {
	origin: number;
	maxMs: number;
}

const TIME_RE = /^Time: (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)/;
const REBOOT_DROP_MS = 1000; // ms falling by more than this means millis() restarted
const CLOCK_SANITY_MS = 36 * 3600 * 1000; // a session-start clock further than this from the upload is an unset RTC

export function anchorLogLines(
	logLines: RawLogLine[] | null | undefined,
	uploadedAt: Date | string | number,
	prev?: AnchorCarry | null
): { lines: AnchoredLine[]; segments: number; carry: AnchorCarry | null } {
	const uploadTime = new Date(uploadedAt).getTime();
	const src = (logLines ?? []).map((l) => ({ ms: Number(l.ms ?? 0) || 0, message: String(l.message ?? '') }));
	if (src.length === 0) return { lines: [], segments: 0, carry: prev ?? null };

	// ---- cut into boot segments. ms = 0 lines (the upload metadata block) never start one. ----
	const segOf: number[] = new Array(src.length).fill(0);
	let seg = 0;
	let lastMs = -1;
	for (let i = 0; i < src.length; i++) {
		const ms = src[i].ms;
		if (ms > 0) {
			if (lastMs > 0 && ms < lastMs - REBOOT_DROP_MS) seg++;
			lastMs = ms;
		}
		segOf[i] = seg;
	}
	const segments = seg + 1;

	const maxMs: number[] = new Array(segments).fill(0);
	const minMs: number[] = new Array(segments).fill(Number.POSITIVE_INFINITY);
	const clockOrigin: (number | null)[] = new Array(segments).fill(null);
	for (let i = 0; i < src.length; i++) {
		const s = segOf[i];
		const ms = src[i].ms;
		if (ms > 0) {
			if (ms > maxMs[s]) maxMs[s] = ms;
			if (ms < minMs[s]) minMs[s] = ms;
		}
		if (clockOrigin[s] == null) {
			const m = TIME_RE.exec(src[i].message);
			if (m) {
				const t = new Date(m[1]).getTime();
				if (Number.isFinite(t) && Math.abs(t - uploadTime) < CLOCK_SANITY_MS && t <= uploadTime + 60_000) clockOrigin[s] = t - ms;
			}
		}
	}

	// ---- origins, newest segment first so rule 4 can lean on the one after it ----
	const origin: number[] = new Array(segments).fill(0);
	const approx: boolean[] = new Array(segments).fill(false);
	for (let s = segments - 1; s >= 0; s--) {
		if (s === segments - 1) {
			// The newest line was written at about uploadedAt — unless the upload itself was held
			// up (booted offline, sent a minute later), which pushes every line late. When the
			// segment also carries the device's own clock and that clock says "earlier, by a
			// plausible hold-up", believe the clock.
			const byUpload = uploadTime - maxMs[s];
			const byClock = clockOrigin[s];
			const held = byClock != null ? byUpload - byClock : 0;
			origin[s] = byClock != null && held > 5_000 && held < 30 * 60_000 ? byClock : byUpload;
		} else if (clockOrigin[s] != null) {
			origin[s] = clockOrigin[s] as number;
		} else if (s === 0 && prev && minMs[0] >= prev.maxMs - REBOOT_DROP_MS) {
			origin[s] = prev.origin;
		} else {
			const nextStart = origin[s + 1] + (Number.isFinite(minMs[s + 1]) ? minMs[s + 1] : 0);
			origin[s] = nextStart - 1000 - maxMs[s];
			approx[s] = true;
		}
	}

	const lines: AnchoredLine[] = src.map((l, i) => {
		const s = segOf[i];
		// The ms = 0 metadata block is written at upload time, not at boot.
		const at = l.ms === 0 && s === 0 ? uploadTime : origin[s] + l.ms;
		return { ms: l.ms, message: l.message, at, segment: s, approx: approx[s] && l.ms !== 0 };
	});
	const last = segments - 1;
	return { lines, segments, carry: { origin: origin[last], maxMs: maxMs[last] } };
}
