/**
 * When the Run tab's Recover button shows (2026-12-08, Alejandro): only when something stops answering.
 *
 *   Shows    the arm Pi quiet for 15 s, or the step runner quiet for 15 s (Stop goes through the runner,
 *            so with the runner quiet Recover is the only button that works). Everything quiet always
 *            includes the Pi, so that case is covered.
 *   Stays    until the arm Pi, the runner and the OT-2 have all answered for 10 s in a row.
 *   BIMS     when the page's own read fails for 15 s, Recover would fail too: bimsQuiet tells the page to
 *            say so instead of offering the button.
 *
 * One reading every few seconds from GET /api/robot-arm/quiet; null when that read itself failed.
 */

export const QUIET_SHOW_MS = 15_000;
export const ANSWERING_HIDE_MS = 10_000;

export interface QuietReading {
	armPi: { answering: boolean; detail: string | null };
	runner: { known: boolean; answering: boolean; quietMs: number; detail: string | null; macHelper?: boolean | null; runId?: string | null };
	ot2: { answering: boolean; quietMs: number; detail: string | null };
}

export interface RecoverWatch {
	/** When the Pi first failed to answer, in a row (this page's clock). */
	piQuietSince: number | null;
	/** When the page's own read first failed, in a row. */
	bimsQuietSince: number | null;
	/** When everything first answered again, in a row. */
	allAnsweringSince: number | null;
	shown: boolean;
	last: QuietReading | null;
}

export const newRecoverWatch = (): RecoverWatch => ({ piQuietSince: null, bimsQuietSince: null, allAnsweringSince: null, shown: false, last: null });

export function stepRecoverWatch(w: RecoverWatch, reading: QuietReading | null, now: number): RecoverWatch {
	if (!reading) return { ...w, bimsQuietSince: w.bimsQuietSince ?? now };
	const piQuietSince = reading.armPi.answering ? null : (w.piQuietSince ?? now);
	const runnerQuiet = reading.runner.known && !reading.runner.answering;
	const all = reading.armPi.answering && !runnerQuiet && reading.ot2.answering;
	const allAnsweringSince = all ? (w.allAnsweringSince ?? now) : null;
	const trigger =
		(piQuietSince != null && now - piQuietSince >= QUIET_SHOW_MS) || (runnerQuiet && reading.runner.quietMs >= QUIET_SHOW_MS);
	let shown = w.shown;
	if (trigger) shown = true;
	else if (shown && allAnsweringSince != null && now - allAnsweringSince >= ANSWERING_HIDE_MS) shown = false;
	return { piQuietSince, bimsQuietSince: null, allAnsweringSince, shown, last: reading };
}

export const bimsQuiet = (w: RecoverWatch, now: number): boolean => w.bimsQuietSince != null && now - w.bimsQuietSince >= QUIET_SHOW_MS;

/** "Recover: Arm Pi And Runner Not Answering 42 s"; plain "Recover" once everything answers again. */
export function recoverLabel(w: RecoverWatch, now: number): string {
	const r = w.last;
	if (!r) return 'Recover';
	// Only what has been quiet 15 s or more is named (2026-12-08: no "Not Answering 6 s").
	const all: { name: string; ms: number }[] = [];
	if (!r.armPi.answering) all.push({ name: 'Arm Pi', ms: w.piQuietSince != null ? now - w.piQuietSince : 0 });
	if (r.runner.known && !r.runner.answering) all.push({ name: 'Runner', ms: r.runner.quietMs });
	if (!r.ot2.answering) all.push({ name: 'OT-2', ms: r.ot2.quietMs });
	const quiet = all.filter((q) => q.ms >= QUIET_SHOW_MS);
	if (!quiet.length) return 'Recover';
	const names = quiet.length === 3 ? 'Nothing' : quiet.map((q) => q.name).join(' And ');
	const s = Math.round(Math.max(...quiet.map((q) => q.ms)) / 1000);
	return `Recover: ${names} ${quiet.length === 3 ? 'Answering' : 'Not Answering'} ${s} s`;
}
