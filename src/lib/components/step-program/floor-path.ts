/**
 * The Run page's local path to a Step Program run (Floor Helper Contract v1):
 * on the lab iMac the floor helper at http://localhost:8790 carries the run's
 * status and its Pause / Resume / Stop / Recover / Grab Tip over the cables, so
 * they work with the internet down. Pure helpers (path choice, the helper's
 * runner summary mapped onto the panel's StepRunView) plus one small fetch
 * wrapper; StepRunPanel.svelte and the run page use them. With no helper, or a
 * helper whose runner is not on the run shown, everything stays on BIMS.
 */
import type { StepRunStatus, StepRunView } from '$lib/server/step-program/service';
import type { RunnerControlAction } from '$lib/step-program/types';

export const FLOOR_HELPER_URL = 'http://localhost:8790';
/** A runner silent this long on the helper (it posts every 5 s) is not trusted: back to BIMS. */
export const FLOOR_FRESH_MS = 15_000;
export const FLOOR_PROBE_TIMEOUT_MS = 1_500;
export const FLOOR_POLL_WAIT_MS = 10_000;
export const FLOOR_CONTROL_TIMEOUT_MS = 3_000;
/** BIMS status poll while the helper carries the run: only the fields the helper lacks. */
export const CLOUD_POLL_MS = 1_000;
export const CLOUD_POLL_FLOOR_MS = 10_000;

export type FloorAction = RunnerControlAction;

export interface FloorHealth {
	ok: boolean;
	version?: string;
	runner: { deviceId: string | null; runId: string | null; lastSeenAt: number; ageMs?: number; state?: string | null } | null;
}

/** The runner's run summary as it posts it to the helper (the BIMS heartbeat `run` field). */
export interface FloorRunnerSummary {
	deviceId?: string | null;
	runId: string;
	state?: string | null;
	reason?: string | null;
	controlSeq?: number | null;
	localControlSeq?: number | null;
	seq?: number | null;
	current?: { ot2?: FloorStep | null; arm?: FloorStep | null } | null;
	carts?: FloorCart[] | null;
	version?: string | null;
	at?: number | null;
}
type FloorStep = { stepId?: string | null; label?: string | null };
type FloorCart = {
	cart: number;
	barcode?: string | null;
	decision?: string | null;
	outcome?: string | null;
	basis?: { mode?: string | null } | null;
};

export interface FloorControl {
	seq: number;
	action: string;
	at: number;
	by: { _id?: string; username?: string };
	ackedAt: number | null;
}

export interface FloorRunResponse {
	state: FloorRunnerSummary | null;
	controls: FloorControl[];
	updatedAt: number;
	/** Helper clock (the same machine as the browser) when the runner last posted. */
	receivedAt: number;
	/** Helper clock when this answer left. */
	now: number;
}

const STATUSES: StepRunStatus[] = ['queued', 'preflight', 'running', 'paused', 'stopping', 'completed', 'stopped', 'failed'];
const TERMINAL: StepRunStatus[] = ['completed', 'stopped', 'failed'];
const asStatus = (s: unknown): StepRunStatus | null => (STATUSES.includes(s as StepRunStatus) ? (s as StepRunStatus) : null);

/** Does the helper's runner carry this run, and has it posted lately? */
export function floorCarriesRun(health: unknown, runId: string, now: number): boolean {
	const h = health as FloorHealth | null;
	const r = h?.ok ? h.runner : null;
	if (!r || !runId || r.runId !== runId) return false;
	const age = typeof r.ageMs === 'number' ? r.ageMs : now - Number(r.lastSeenAt);
	return Number.isFinite(age) && age < FLOOR_FRESH_MS;
}

/** Can this /run answer drive the panel? Its runner must have posted lately, unless the run has ended. */
export function floorRunUsable(resp: unknown, runId: string): resp is FloorRunResponse {
	const r = resp as FloorRunResponse | null;
	if (!r?.state || r.state.runId !== runId) return false;
	const st = asStatus(r.state.state);
	if (st && TERMINAL.includes(st)) return true;
	const age = Number(r.now) - Number(r.receivedAt);
	return Number.isFinite(age) && age < FLOOR_FRESH_MS;
}

/** The long-poll query after an answer: wake on a new state seq or any later change. */
export function floorPollQuery(last: FloorRunResponse | null, waitMs = FLOOR_POLL_WAIT_MS): string {
	const q = new URLSearchParams();
	if (last) {
		q.set('after', String(last.state?.seq ?? ''));
		q.set('since', String(last.updatedAt));
	}
	q.set('waitMs', String(waitMs));
	return q.toString();
}

const iso = (ms: number | null | undefined) => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

/**
 * The panel's view with the helper's live fields laid over BIMS's: status,
 * current steps, cart outcomes so far, the newest control and when the runner
 * last spoke. Everything the helper does not carry (names, links, cart check
 * disagreements, the started line) stays BIMS's. A run BIMS has ended stays
 * BIMS's whole.
 */
export function mapFloorRun(cloud: StepRunView, floor: FloorRunResponse | null): StepRunView {
	const s = floor?.state;
	if (!s || s.runId !== cloud._id || TERMINAL.includes(cloud.status)) return cloud;
	const status = asStatus(s.state) ?? cloud.status;
	const ended = TERMINAL.includes(status);

	const step = (f: FloorStep | null | undefined, c: StepRunView['current']['ot2']) =>
		f?.stepId ? { stepId: String(f.stepId), label: String(f.label || f.stepId) } : c;

	const byCart = new Map<number, StepRunView['cartOutcomes'][number]>();
	for (const c of cloud.cartOutcomes) byCart.set(c.cart, { ...c });
	for (const f of Array.isArray(s.carts) ? s.carts : []) {
		const n = Number(f?.cart);
		if (!Number.isInteger(n)) continue;
		const prev = byCart.get(n) ?? { cart: n, barcode: null, decision: null, outcome: null };
		const decision = f.decision === 'fill' || f.decision === 'skip' ? f.decision : null;
		const outcome = f.outcome === 'filled' || f.outcome === 'skipped' ? f.outcome : null;
		byCart.set(n, {
			...prev,
			barcode: typeof f.barcode === 'string' && f.barcode ? f.barcode : prev.barcode,
			decision: decision ?? prev.decision,
			outcome: outcome ?? prev.outcome,
			...(f.basis?.mode === 'prefetched' ? { decidedOnPi: true } : {})
		});
	}

	const newest = floor!.controls.length ? floor!.controls.reduce((a, b) => (b.seq > a.seq ? b : a)) : null;
	const local = newest ? { seq: newest.seq, action: newest.action as RunnerControlAction, acked: !!newest.ackedAt } : null;
	// A pending control wins, whichever way it went; otherwise the helper's newest.
	const control = local && !local.acked ? local : cloud.control && !cloud.control.acked ? cloud.control : (local ?? cloud.control);

	const heard = iso(floor!.receivedAt);
	const lastEventAt = heard && (!cloud.lastEventAt || heard > cloud.lastEventAt) ? heard : cloud.lastEventAt;

	return {
		...cloud,
		status,
		current: { ot2: step(s.current?.ot2, cloud.current.ot2), arm: step(s.current?.arm, cloud.current.arm) },
		cartOutcomes: [...byCart.values()].sort((a, b) => a.cart - b.cart),
		control,
		lastEventAt,
		error: cloud.error ?? (status === 'failed' && s.reason ? String(s.reason) : null),
		pauseReason: status === 'paused' ? (s.reason ? String(s.reason) : cloud.pauseReason) : null,
		endedAt: cloud.endedAt ?? (ended ? heard : null)
	};
}

/** The signed-in user from the page data, as the helper wants it. */
export function floorUser(data: unknown): { _id: string; username: string } | null {
	const u = (data as { user?: { _id?: unknown; username?: unknown } } | null)?.user;
	return u && typeof u._id === 'string' && typeof u.username === 'string' && u._id && u.username ? { _id: u._id, username: u.username } : null;
}

/** The panel action → the helper action ('retryTip:<well>' for Grab Tip From). */
export const floorAction = (a: 'pause' | 'resume' | 'stop' | 'abort' | 'retryTip', well?: string): FloorAction =>
	a === 'retryTip' ? `retryTip:${well ?? ''}` : a;

export type FloorAnswer = { ok: true; status: number; body: any } | { ok: false; status: number; body: any } | { ok: false; status: 0; body: null };

/** fetch to the helper with a timeout; never throws (status 0 = no answer). */
export async function floorFetch(
	fetchFn: typeof fetch,
	path: string,
	opts: { method?: 'GET' | 'POST'; json?: unknown; timeoutMs: number; signal?: AbortSignal }
): Promise<FloorAnswer> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
	const onAbort = () => ctrl.abort();
	opts.signal?.addEventListener('abort', onAbort);
	try {
		const res = await fetchFn(`${FLOOR_HELPER_URL}${path}`, {
			method: opts.method ?? 'GET',
			signal: ctrl.signal,
			cache: 'no-store',
			credentials: 'omit',
			...(opts.json !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts.json) } : {})
		});
		const body = res.status === 204 ? null : await res.json().catch(() => null);
		return res.ok ? { ok: true, status: res.status, body } : { ok: false, status: res.status, body };
	} catch {
		return { ok: false, status: 0, body: null };
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener('abort', onAbort);
	}
}

/**
 * Send one control to the helper. 'sent': it took it. 'refused': it answered
 * with a reason (the BIMS refusal text) to show as is. 'unreachable': no
 * helper, or it does not carry this run; the caller goes to BIMS.
 */
export async function sendFloorControl(
	fetchFn: typeof fetch,
	runId: string,
	action: FloorAction,
	by: { _id: string; username: string },
	timeoutMs = FLOOR_CONTROL_TIMEOUT_MS
): Promise<{ result: 'sent'; seq: number } | { result: 'refused'; error: string } | { result: 'unreachable' }> {
	const r = await floorFetch(fetchFn, `/run/${encodeURIComponent(runId)}/control`, { method: 'POST', json: { action, by }, timeoutMs });
	if (r.ok && typeof r.body?.seq === 'number') return { result: 'sent', seq: r.body.seq };
	if ((r.status === 409 || r.status === 400) && typeof r.body?.error === 'string') return { result: 'refused', error: r.body.error };
	return { result: 'unreachable' };
}

/** The answer with a just-sent control added, so the panel shows it pending at once. */
export function withSentControl(floor: FloorRunResponse, seq: number, action: FloorAction, by: { _id: string; username: string }, now: number): FloorRunResponse {
	if (floor.controls.some((c) => c.seq === seq)) return floor;
	return { ...floor, controls: [...floor.controls, { seq, action, at: now, by, ackedAt: null }] };
}

/** How often the page asks the helper for a new run: often once the helper has answered (the lab iMac), rarely otherwise. */
export const FLOOR_WATCH_MS = 3_000;
export const FLOOR_WATCH_IDLE_MS = 30_000;

/**
 * A run the helper's runner has started that this page is not showing yet (2026-12-09: the Mac's Run page
 * picks up a run started from any computer without a reload). The runner must have posted lately and its
 * run must not be over. BIMS then confirms it belongs to the robot on screen.
 */
export function floorNewRunId(health: unknown, shownRunId: string | null, now: number): string | null {
	const h = health as FloorHealth | null;
	const r = h?.ok ? h.runner : null;
	if (!r?.runId || r.runId === shownRunId) return null;
	const st = asStatus(r.state ?? null);
	if (st && TERMINAL.includes(st)) return null;
	const age = typeof r.ageMs === 'number' ? r.ageMs : now - Number(r.lastSeenAt);
	return Number.isFinite(age) && age < FLOOR_FRESH_MS ? r.runId : null;
}
