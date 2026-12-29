/**
 * Agent session state machine (pure: no DB, no clock of its own).
 *
 *   requested → claimed → starting → running → ended | failed
 *   anything not finished → failed
 *   cancelled, expired: set by BIMS only (never accepted from the runner)
 */
export const SESSION_STATUSES = [
	'requested', 'claimed', 'starting', 'running', 'ended', 'failed', 'cancelled', 'expired'
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/** A session that still holds the task: a second spawn on the same item is refused. */
export const LIVE_STATUSES = ['requested', 'claimed', 'starting', 'running'] as const;
/** A runner owns these and must keep reporting. */
export const RUNNER_HELD_STATUSES = ['claimed', 'starting', 'running'] as const;
export const FINAL_STATUSES = ['ended', 'failed', 'cancelled', 'expired'] as const;
/** What a runner may put in a report. */
export const RUNNER_REPORT_STATUSES = ['starting', 'running', 'ended', 'failed'] as const;

export const SESSION_HOURS = 24;
export const SESSION_MS = SESSION_HOURS * 60 * 60 * 1000;
export const RUNNER_SILENT_MS = 5 * 60 * 1000;
export const RUNNER_SILENT_ERROR = 'runner silent';
/** PRD 07 R22: a request nobody claims within 10 minutes is cancelled. */
export const UNCLAIMED_MS = 10 * 60 * 1000;
export const UNCLAIMED_ERROR = 'no runner claimed it';
/** PRD 07 R23: BIMS closes a running session itself this long after `expiresAt`. */
export const EXPIRY_GRACE_MS = 10 * 60 * 1000;
/** PRD 07 R25: no runner call for this long (in working hours) raises the alert. */
export const RUNNER_ALERT_MS = 10 * 60 * 1000;
export const ENDED_REASONS = ['finished', 'stopped', 'expired_24h', 'crashed', 'reboot'] as const;

const has = (list: readonly string[], s: unknown): boolean => typeof s === 'string' && list.includes(s);
export const isSessionStatus = (s: unknown): s is SessionStatus => has(SESSION_STATUSES, s);
export const isLive = (s: unknown): boolean => has(LIVE_STATUSES, s);
export const isRunnerHeld = (s: unknown): boolean => has(RUNNER_HELD_STATUSES, s);
export const isFinal = (s: unknown): boolean => has(FINAL_STATUSES, s);

const ORDER: Record<string, number> = { claimed: 1, starting: 2, running: 3 };

export type MoveVerdict = { ok: true; change: boolean } | { ok: false; reason: string };

/**
 * May a runner report move a session from `from` to `to`?
 * A report that repeats the current status is a heartbeat (`change: false`), also for a
 * finished session, so a retried final report is not an error.
 */
export function checkRunnerMove(from: string, to: string): MoveVerdict {
	if (!has(RUNNER_REPORT_STATUSES, to)) return { ok: false, reason: `a runner cannot report "${to}"` };
	if (from === to) return { ok: true, change: false };
	if (isFinal(from)) return { ok: false, reason: `session is already ${from}` };
	if (from === 'requested') return { ok: false, reason: 'session has not been claimed' };
	if (to === 'failed') return { ok: true, change: true };
	if (to === 'ended') {
		return from === 'running' ? { ok: true, change: true } : { ok: false, reason: `cannot move ${from} → ended` };
	}
	// starting | running: exactly one step forward.
	return ORDER[to] === ORDER[from] + 1
		? { ok: true, change: true }
		: { ok: false, reason: `cannot move ${from} → ${to}` };
}

type Timed = { status: string; lastReportAt?: Date | string | null; claimedAt?: Date | string | null; expiresAt?: Date | string | null; stopRequested?: boolean | null };
const ms = (d: Date | string | null | undefined): number | null => (d ? new Date(d).getTime() : null);

/** Held by a runner that has not reported for more than 5 minutes. */
export function isRunnerSilent(s: Timed, now: Date = new Date()): boolean {
	if (!isRunnerHeld(s.status)) return false;
	const last = ms(s.lastReportAt) ?? ms(s.claimedAt);
	return last !== null && now.getTime() - last > RUNNER_SILENT_MS;
}

export function isPastExpiry(s: Timed, now: Date = new Date()): boolean {
	const at = ms(s.expiresAt);
	return at !== null && now.getTime() >= at;
}

/** The `stop` flag of a report answer: someone asked, the 24 h are over, or the session is finished. */
export function shouldStop(s: Timed, now: Date = new Date()): boolean {
	return Boolean(s.stopRequested) || isPastExpiry(s, now) || isFinal(s.status);
}

/**
 * The status BIMS stores when the runner reports `ended`: `expired` when the 24 h ran
 * out (and nobody asked for the stop), otherwise `ended`.
 */
export function finalStatusForEnd(s: Timed, now: Date = new Date()): 'ended' | 'expired' {
	return !s.stopRequested && isPastExpiry(s, now) ? 'expired' : 'ended';
}

export function expiryFor(startedAt: Date): Date {
	return new Date(startedAt.getTime() + SESSION_MS);
}

/** Who may stop a session: the requester, the person it is for, or an admin. */
export function canStop(
	s: { requestedBy?: { _id?: string | null } | null; forUser?: { _id?: string | null } | null },
	user: { _id: string },
	admin: boolean
): boolean {
	if (admin) return true;
	const id = String(user._id);
	return s.requestedBy?._id === id || s.forUser?._id === id;
}

/** PRD 07 R25: Mon–Fri 08:00–18:00 in the lab's time zone. */
export function isLabWorkingHours(now: Date, timeZone: string): boolean {
	const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(now);
	const day = parts.find((p) => p.type === 'weekday')?.value ?? '';
	const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? -1);
	return !['Sat', 'Sun'].includes(day) && hour >= 8 && hour < 18;
}

/** PRD 07 R25: is an alert due? Pure, so the rule can be tested without a database. */
export function runnerAlertDue(
	s: { spawnEnabled?: boolean | null; runnerLastSeenAt?: Date | string | null; runnerAlertSentAt?: Date | string | null },
	now: Date,
	timeZone: string
): boolean {
	if (s.spawnEnabled !== true || !isLabWorkingHours(now, timeZone)) return false;
	const seen = ms(s.runnerLastSeenAt);
	if (seen !== null && now.getTime() - seen <= RUNNER_ALERT_MS) return false;
	const sent = ms(s.runnerAlertSentAt);
	// One email per outage: none yet, or the last one was for an earlier outage (the runner came back after it).
	return sent === null || (seen !== null && sent < seen);
}

export function isRunnerQuiet(lastSeenAt: Date | string | null | undefined, now: Date = new Date()): boolean {
	const seen = ms(lastSeenAt);
	return seen === null || now.getTime() - seen > RUNNER_ALERT_MS;
}
