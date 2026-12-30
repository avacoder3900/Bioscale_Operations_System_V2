/**
 * PERM-05 unit tests — the parts that need no DB.
 * Run: npm run test:unit
 */
import { describe, it, expect } from 'vitest';
import {
	assertHumanOnly,
	HumanOnlyError,
	HUMAN_ONLY_ACTIONS,
	humanOnlyMessage,
	MISSING_ACTOR_MESSAGE,
	unknownActorMessage
} from './machine-actor';

describe('assertHumanOnly — bots are permanent non-admins', () => {
	it('refuses every admin-gated action', () => {
		for (const id of Object.keys(HUMAN_ONLY_ACTIONS)) {
			expect(() => assertHumanOnly(id)).toThrow(HumanOnlyError);
		}
	});

	it('allows ordinary operator-level actions', () => {
		for (const id of ['kanban_capture', 'kanban_update_task', 'send_message', 'kanban_reorder_queue']) {
			expect(() => assertHumanOnly(id)).not.toThrow();
		}
	});

	it('the board gate ids went with the board (hub PRD 05 R7); the standing target stays human-only', () => {
		for (const id of ['kanban_replenish', 'kanban_demote', 'kanban_reorder_ready', 'kanban_set_policy', 'kanban_set_template', 'kanban_decide_proposal']) {
			expect(HUMAN_ONLY_ACTIONS[id], id).toBeUndefined();
			expect(() => assertHumanOnly(id)).not.toThrow();
		}
		expect(() => assertHumanOnly('kanban_set_standing_target')).toThrow(HumanOnlyError);
	});
});

describe('refusal messages are written to be acted on by the model', () => {
	it('missing actor tells it to ask, not to guess or self-name', () => {
		expect(MISSING_ACTOR_MESSAGE).toMatch(/ask/i);
		expect(MISSING_ACTOR_MESSAGE).toMatch(/not guess/i);
		expect(MISSING_ACTOR_MESSAGE).toMatch(/reuse/i);
	});

	it('unknown actor names the rejected value and states nothing happened', () => {
		const msg = unknownActorMessage('nobody');
		expect(msg).toContain('"nobody"');
		expect(msg).toMatch(/not performed/i);
	});

	it('human-only names the action and where a person does it', () => {
		const msg = humanOnlyMessage('Committing work', 'Kanban → Inventory');
		expect(msg).toContain('Committing work');
		expect(msg).toContain('Kanban → Inventory');
		expect(msg).toMatch(/human-only/i);
	});
});

// ---------------------------------------------------------------------------
// PRD 01 — the human-only check at the route (R1, R6, R8, R17a)
// ---------------------------------------------------------------------------
import { beforeEach, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { requireHuman, requireHumanOrThrow } from './machine-actor';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, audit: [] as any[] }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db/models', () => ({
	User: {},
	AuditLog: { create: async (row: any) => mocks.audit.push(row) }
}));
vi.mock('$lib/server/db/utils', () => ({ generateId: () => 'gen' }));

// Placeholders, 32+ characters. Not keys.
const AGENT_KEY = 'unit-agent-placeholder-' + 'a1'.repeat(10);
const INTERNAL_KEY = 'unit-internal-placeholder-' + 'b2'.repeat(10);
const person = { _id: 'u1', username: 'jacob' };
const gateEvent = (headers: Record<string, string>, user: typeof person | null) => ({
	locals: { user },
	request: new Request('https://bims.test/api/agent/approvals', { method: 'PATCH', headers }),
	url: new URL('https://bims.test/api/agent/approvals')
});

describe('requireHuman — only a signed-in person passes (PRD 01 R1)', () => {
	beforeEach(() => {
		mocks.audit.length = 0;
		for (const k of Object.keys(mocks.env)) delete mocks.env[k];
		Object.assign(mocks.env, { AGENT_API_KEY: AGENT_KEY, MCP_INTERNAL_KEY: INTERNAL_KEY });
	});

	it('a session passes and writes nothing', async () => {
		const gate = await requireHuman(gateEvent({}, person), 'decide_approval_request');
		expect(gate).toEqual({ ok: true, user: person });
		expect(mocks.audit).toHaveLength(0);
	});

	it('a key and no session: 403 HUMAN_ONLY in the exact body shape, and a MACHINE_REFUSED audit row', async () => {
		const forms: Record<string, string>[] = [{ 'x-api-key': AGENT_KEY }, { 'x-agent-api-key': AGENT_KEY }, { authorization: `Bearer ${AGENT_KEY}` }];
		for (const headers of forms) {
			mocks.audit.length = 0;
			const gate = await requireHuman(gateEvent(headers, null), 'decide_approval_request', { reportedActor: 'jacob' });
			if (gate.ok) throw new Error('expected a refusal');
			expect(gate.status).toBe(403);
			expect(gate.response.status).toBe(403);
			const body = await gate.response.json();
			expect(Object.keys(body).sort()).toEqual(['actionId', 'code', 'error', 'success']);
			expect(body).toMatchObject({ success: false, code: 'HUMAN_ONLY', actionId: 'decide_approval_request' });
			expect(body.error).toContain('Deciding an approval request is a human-only action');
			expect(body.error).toContain('BIMS → Approvals');
			expect(mocks.audit).toHaveLength(1);
			expect(mocks.audit[0]).toMatchObject({
				tableName: 'machine_activity',
				action: 'MACHINE_REFUSED',
				changedBy: 'agent-shared',
				newData: {
					keyIdentity: 'agent-shared',
					reportedActor: 'jacob',
					channel: 'agent-api',
					tool: 'decide_approval_request',
					path: '/api/agent/approvals',
					method: 'PATCH',
					reason: 'human_only',
					actionId: 'decide_approval_request'
				}
			});
			expect(JSON.stringify(mocks.audit[0])).not.toContain(AGENT_KEY);
		}
	});

	it('the key identity in the audit row is the key that was presented', async () => {
		await requireHuman(gateEvent({ 'x-api-key': INTERNAL_KEY, 'x-bims-internal': 'mcp' }, null), 'kanban_set_standing_target');
		expect(mocks.audit[0].newData).toMatchObject({ keyIdentity: 'mcp-connector', channel: 'mcp' });
		await requireHuman(gateEvent({ 'x-api-key': 'not-a-key-at-all' }, null), 'kanban_set_standing_target');
		expect(mocks.audit[1].newData.keyIdentity).toBe('unknown-key');
		expect(JSON.stringify(mocks.audit[1])).not.toContain('not-a-key-at-all');
	});

	it('neither a key nor a session: 401 and no audit row', async () => {
		const gate = await requireHuman(gateEvent({}, null), 'decide_approval_request');
		if (gate.ok) throw new Error('expected a refusal');
		expect(gate.status).toBe(401);
		expect(await gate.response.json()).toMatchObject({ success: false, code: 'UNAUTHENTICATED' });
		expect(mocks.audit).toHaveLength(0);
	});

	it('an internal MCP call is a machine call even when a session cookie rode along', async () => {
		const gate = await requireHuman(gateEvent({ 'x-api-key': INTERNAL_KEY, 'x-bims-internal': 'mcp' }, person), 'decide_approval_request');
		expect(gate.ok).toBe(false);
		expect(mocks.audit).toHaveLength(1);
	});

	it('requireHumanOrThrow returns the user or throws the same status (form actions)', async () => {
		expect(await requireHumanOrThrow(gateEvent({}, person), 'assay_lock')).toEqual(person);
		await expect(requireHumanOrThrow(gateEvent({ 'x-api-key': AGENT_KEY }, null), 'assay_lock')).rejects.toMatchObject({ status: 403 });
		await expect(requireHumanOrThrow(gateEvent({}, null), 'assay_lock')).rejects.toMatchObject({ status: 401 });
	});
});

const REPO = resolve(__dirname, '../../..');
function sourceFiles(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) sourceFiles(p, out);
		else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('machine-actor.ts')) out.push(p);
	}
	return out;
}
const SOURCES = [...sourceFiles(join(REPO, 'src/routes')), ...sourceFiles(join(REPO, 'src/lib/server'))].map((p) => ({
	path: p.slice(REPO.length + 1),
	text: readFileSync(p, 'utf8')
}));
const callPattern = (id: string) => new RegExp(`requireHuman(?:OrThrow)?\\(\\s*[^()]*?,\\s*'${id}'`);
/** Files under src/routes and src/lib/server that call the route check with this action id. */
const callersOf = (id: string) => SOURCES.filter((f) => callPattern(id).test(f.text)).map((f) => f.path);

describe('HUMAN_ONLY_ACTIONS is the single list (PRD 01 R8, R17a)', () => {
	it('the two hub actions are in the list', () => {
		expect(HUMAN_ONLY_ACTIONS.hub_settings_write).toBeTruthy();
		expect(HUMAN_ONLY_ACTIONS.hub_spawn).toBeTruthy();
	});

	it.each(Object.keys(HUMAN_ONLY_ACTIONS))('%s is enforced by a requireHuman call at a route or service', (id) => {
		expect(callersOf(id), `no requireHuman(…, '${id}') call found — add the route check or remove the entry`).not.toEqual([]);
	});

	it('an entry with no caller would fail the test above', () => {
		expect(callersOf('made_up_action_with_no_route')).toEqual([]);
	});

	it('every requireHuman call names an id that is in the list', () => {
		const any = /requireHuman(?:OrThrow)?\(\s*[^()]*?,\s*'([a-z_]+)'/g;
		for (const f of SOURCES) {
			for (const m of f.text.matchAll(any)) expect(Object.keys(HUMAN_ONLY_ACTIONS), `${f.path} uses '${m[1]}'`).toContain(m[1]);
		}
	});
});

describe('docs/agent/HUMAN-ONLY.md lists where each action is performed (PRD 01 R6)', () => {
	const doc = readFileSync(join(REPO, 'docs/agent/HUMAN-ONLY.md'), 'utf8');
	const rows = [...doc.matchAll(/^\| `([a-z_]+)` \| `(src\/[^`]+)` \|/gm)].map((m) => ({ id: m[1], file: m[2] }));

	it('has a row for every id in the list, and no row for an id that is not', () => {
		expect(rows.length).toBeGreaterThan(0);
		expect([...new Set(rows.map((r) => r.id))].sort()).toEqual(Object.keys(HUMAN_ONLY_ACTIONS).sort());
	});

	it.each(rows.map((r) => [r.id, r.file]))('%s — %s calls the session check and a page never accepts a key', (id, file) => {
		expect(existsSync(join(REPO, file)), `${file} does not exist`).toBe(true);
		const text = readFileSync(join(REPO, file), 'utf8');
		expect(callPattern(id).test(text), `${file} does not call requireHuman with '${id}'`).toBe(true);
		if (file.endsWith('+page.server.ts')) expect(text).not.toMatch(/requireAgentApiKey|isAgentApiKey|identifyAgentKey/);
	});

	it('every file that calls the check is listed', () => {
		const listed = new Set(rows.map((r) => `${r.id} ${r.file}`));
		for (const id of Object.keys(HUMAN_ONLY_ACTIONS)) {
			for (const file of callersOf(id)) expect(listed, `add a row for ${id} in ${file}`).toContain(`${id} ${file}`);
		}
	});
});
