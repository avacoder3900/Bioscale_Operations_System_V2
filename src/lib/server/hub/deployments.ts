/**
 * Deployments for the team brief (hub PRD 16 R8): the last 15 from the Vercel API, read with a
 * read-only token. No token, a slow answer or an error gives `{ connected: false, reason }`:
 * this never throws, and the token is never logged or returned.
 */
export const DEPLOYMENTS_MAX = 15;
const TIMEOUT_MS = 5000;

export type DeploymentRow = {
	target: 'production' | 'preview';
	branch: string | null;
	sha: string | null;
	subject: string | null;
	state: string;
	createdAt: string | null;
	host: string | null;
};
export type DeploymentsBrief =
	| { connected: false; reason: string }
	| { connected: true; production: { sha: string | null; subject: string | null; createdAt: string | null } | null; items: DeploymentRow[] };

// eslint-disable-next-line no-control-regex
const line = (v: unknown, max: number): string | null => {
	if (typeof v !== 'string') return null;
	const s = v.split('\n')[0].replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
	return s ? (s.length > max ? `${s.slice(0, max - 1)}…` : s) : null;
};

/** Pure: the Vercel "list deployments" answer → the brief's rows. */
export function shapeDeployments(body: unknown): DeploymentsBrief {
	const list = (body as any)?.deployments;
	if (!Array.isArray(list)) return { connected: false, reason: 'Unexpected answer from the deployments API' };
	const items: DeploymentRow[] = list.slice(0, DEPLOYMENTS_MAX).map((d: any) => {
		const meta = d?.meta && typeof d.meta === 'object' ? d.meta : {};
		const sha = typeof meta.githubCommitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(meta.githubCommitSha) ? meta.githubCommitSha.slice(0, 8) : null;
		const created = Number(d?.created ?? d?.createdAt);
		const host = line(d?.url, 200);
		return {
			target: d?.target === 'production' ? 'production' : 'preview',
			branch: line(meta.githubCommitRef, 120),
			sha,
			subject: line(meta.githubCommitMessage, 160),
			state: line(d?.readyState ?? d?.state, 20) ?? 'UNKNOWN',
			createdAt: Number.isFinite(created) && created > 0 ? new Date(created).toISOString() : null,
			host: host ? host.replace(/^https?:\/\//, '').split('/')[0] : null
		};
	});
	const live = items.find((i) => i.target === 'production' && i.state === 'READY') ?? null;
	return { connected: true, production: live ? { sha: live.sha, subject: live.subject, createdAt: live.createdAt } : null, items };
}

type Env = Record<string, string | undefined>;

async function readEnv(): Promise<Env> {
	try {
		const mod = await import('$env/dynamic/private');
		return { ...process.env, ...(mod.env as Env) };
	} catch {
		return process.env;
	}
}

export async function fetchDeployments(opts: { env?: Env; fetchFn?: typeof fetch } = {}): Promise<DeploymentsBrief> {
	try {
		const env = opts.env ?? (await readEnv());
		const token = env.VERCEL_READ_TOKEN;
		const projectId = env.VERCEL_PROJECT_ID;
		if (!token || !projectId) return { connected: false, reason: 'Not connected' };
		const url = new URL('https://api.vercel.com/v6/deployments');
		url.searchParams.set('projectId', projectId);
		url.searchParams.set('limit', String(DEPLOYMENTS_MAX));
		if (env.VERCEL_TEAM_ID) url.searchParams.set('teamId', env.VERCEL_TEAM_ID);
		const res = await (opts.fetchFn ?? fetch)(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!res.ok) return { connected: false, reason: `Deployments API answered ${res.status}` };
		return shapeDeployments(await res.json());
	} catch (e) {
		const name = e instanceof Error ? e.name : '';
		return { connected: false, reason: name === 'TimeoutError' || name === 'AbortError' ? 'Deployments API timed out' : 'Deployments API not reachable' };
	}
}
