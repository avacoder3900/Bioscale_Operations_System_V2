/**
 * Browser-side helpers for agent sessions, shared by every SpawnButton on a page:
 * one request for all live sessions (not one per item), cached for a few seconds.
 */
export type HubSession = {
	id: string;
	taskId: string;
	taskTitle: string | null;
	trackingNumber: string | null;
	requestedBy: { _id: string; username: string } | null;
	forUser: { _id: string; username: string } | null;
	workArea: string;
	status: string;
	runnerId: string | null;
	sessionName: string | null;
	remoteUrl: string | null;
	branch: string | null;
	worktreePath?: string | null;
	claimedAt?: string | null;
	stopRequestedBy?: { _id: string | null; username: string } | null;
	stopRequestedAt?: string | null;
	startPackage?: Record<string, unknown> | null;
	requestedAt: string | null;
	startedAt: string | null;
	endedAt: string | null;
	expiresAt: string | null;
	lastReportAt: string | null;
	lastNote: string | null;
	stopRequested: boolean;
	error: string | null;
	receipt: { summary: string | null; endedReason: string | null; commits: string[]; filesChanged: number | null } | null;
};

export type RunnerStatus = { lastSeenAt: string | null; id: string | null; silent: boolean };
export type HubOverview = { sessions: HubSession[]; spawnEnabled: boolean; canSpawn: boolean; runner?: RunnerStatus };

/** A finished session stays on the Spawn button as "Ended <time>" for this long (PRD 07 § 8.1). */
export const ENDED_SHOWN_MS = 60 * 60 * 1000;
export const endedRecently = (s: { endedAt?: string | null } | null | undefined, now = Date.now()): boolean =>
	!!s?.endedAt && now - new Date(s.endedAt).getTime() < ENDED_SHOWN_MS;

/** The name the server will give the session (same rule as server/hub/session-name.ts; a unit test keeps them equal). */
export function previewSessionName(input: { username: string; trackingNumber?: string | null; taskId: string; title: string }): string {
	const slug = (text: string, max: number) =>
		String(text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/g, '');
	const id6 = (String(input.taskId ?? '').replace(/[^A-Za-z0-9]/g, '') || 'xxxxxx').slice(0, 6).toLowerCase();
	return `${slug(input.username, 24) || 'user'}-${slug(input.trackingNumber ?? '', 24) || id6}-${slug(input.title, 30) || 'task'}`;
}

export const LIVE = ['requested', 'claimed', 'starting', 'running'];
export const isLive = (status: string | null | undefined): boolean => !!status && LIVE.includes(status);

export const STATUS_LABEL: Record<string, string> = {
	requested: 'Waiting for the runner',
	claimed: 'Runner picked it up',
	starting: 'Starting',
	running: 'Running',
	ended: 'Ended',
	failed: 'Failed',
	cancelled: 'Cancelled',
	expired: 'Ended after 24 h'
};

async function getJson<T>(url: string): Promise<T> {
	const res = await fetch(url, { headers: { accept: 'application/json' } });
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body?.error ?? body?.message ?? `Request failed (${res.status})`);
	return body as T;
}

let overview: { at: number; promise: Promise<HubOverview> } | null = null;
const OVERVIEW_TTL_MS = 4000;

/** All live sessions plus the off switch and the user's permission. Shared and cached. */
export function loadOverview(force = false): Promise<HubOverview> {
	if (!force && overview && Date.now() - overview.at < OVERVIEW_TTL_MS) return overview.promise;
	const promise = getJson<HubOverview>('/api/hub/sessions?active=1');
	overview = { at: Date.now(), promise };
	promise.catch(() => {
		if (overview?.promise === promise) overview = null;
	});
	return promise;
}

/** Newest session of one task (live or finished), or null. */
export async function loadTaskSession(taskId: string): Promise<{ session: HubSession | null; spawnEnabled: boolean; canSpawn: boolean; runner?: RunnerStatus }> {
	const data = await getJson<HubOverview>(`/api/hub/sessions?task=${encodeURIComponent(taskId)}`);
	return { session: data.sessions[0] ?? null, spawnEnabled: data.spawnEnabled, canSpawn: data.canSpawn, runner: data.runner };
}

/** One session with its frozen start package (row detail on the sessions page). */
export async function loadSession(sessionId: string): Promise<HubSession> {
	return (await getJson<{ session: HubSession }>(`/api/hub/sessions/${encodeURIComponent(sessionId)}`)).session;
}

async function postJson<T>(url: string, body?: unknown): Promise<T> {
	const res = await fetch(url, {
		method: 'POST',
		headers: { 'content-type': 'application/json', accept: 'application/json' },
		body: JSON.stringify(body ?? {})
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) {
		const err = new Error(data?.error ?? data?.message ?? `Request failed (${res.status})`) as Error & { code?: string; status?: number };
		err.code = data?.code;
		err.status = res.status;
		throw err;
	}
	return data as T;
}

export async function spawnSession(taskId: string, password: string): Promise<HubSession> {
	const data = await postJson<{ session: HubSession }>(`/api/list/items/${encodeURIComponent(taskId)}/spawn`, { password });
	overview = null;
	return data.session;
}

export async function stopSession(sessionId: string): Promise<HubSession> {
	const data = await postJson<{ session: HubSession }>(`/api/hub/sessions/${encodeURIComponent(sessionId)}/stop`);
	overview = null;
	return data.session;
}

export async function setSpawnEnabled(spawnEnabled: boolean): Promise<boolean> {
	const data = await postJson<{ settings: { spawnEnabled: boolean } }>('/api/hub/settings', { spawnEnabled });
	overview = null;
	return data.settings.spawnEnabled;
}

export function fmtTime(iso: string | null | undefined): string {
	if (!iso) return '';
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return '';
	return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
