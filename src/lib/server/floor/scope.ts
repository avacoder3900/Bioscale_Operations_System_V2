/** Lease scopes (LOCAL-FIRST-1-C): `run:<stepProgramRunId>` in Phase 3. Shared by the floor and the cloud. */

/** A floor's id (FLOOR_ID, the `floor:<id>` lease owner): a short plain lower-case name. */
export const FLOOR_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const runScopeOf = (runId: string) => `run:${runId}`;

/** The run id of a `run:<id>` scope; null for anything else. */
export function runIdOfScope(scope: unknown): string | null {
	const s = String(scope ?? '');
	if (!s.startsWith('run:')) return null;
	const id = s.slice(4);
	return RUN_ID_RE.test(id) ? id : null;
}
