/**
 * Team brief, map and start package v2 (hub PRD 16). Pure unit tests: no database, no network.
 * Run: npm run test:unit
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
	shapeTeamBrief,
	buildTrail,
	handoffsOf,
	firstSentence,
	relationBetween,
	taskRelation,
	BRIEF_CAPS,
	type BriefInputs,
	type NoteRow,
	type TeamBrief
} from './team-brief';
import { MAP_TEXT, MAP_MAX_BYTES, MAP_HEADINGS } from './map';
import { shapeDeployments, fetchDeployments } from './deployments';
import { buildStartPackage, PACKAGE_MAX_BYTES } from './start-package';
import { briefErrorText } from './sessions';

const NOW = new Date('2026-12-30T18:00:00Z');
const day = (n: number) => new Date(Date.UTC(2026, 11, n, 12));
const handoff = (session: string, by: string, n: number, body = '# Handoff\n## Done\nWired the thing. More text.') => ({
	_id: `h-${session}`,
	content: `Agent session ${session} — requested by ${by}, ended Dec ${n}, 2026, 12:00 (finished).\n\n${body}`,
	createdAt: day(n),
	createdBy: { _id: 'system', username: 'system' }
});
const person = (id: string, username: string) => ({ _id: id, username });
let seq = 0;
const mk = (over: Record<string, unknown> = {}) => {
	seq++;
	return {
		_id: `t${seq}`,
		trackingNumber: `TASK-${seq}`,
		title: `Task ${seq}`,
		listStatus: 'on_list',
		status: 'ready',
		assignee: { _id: 'u1', username: 'jacob' },
		workMode: 'either',
		workArea: 'none',
		tags: [],
		links: [],
		comments: [],
		createdAt: day(1),
		...over
	};
};
const base = (over: Partial<BriefInputs> = {}): BriefInputs => ({
	task: { _id: 'me', trackingNumber: 'TASK-900', title: 'Mine', links: [], comments: [], workArea: 'bims' },
	workArea: 'bims',
	people: [person('u1', 'jacob'), person('u2', 'alejandro'), person('u3', 'andres')],
	openTasks: [],
	relatedTasks: [],
	sessions: [],
	sessionTasks: [],
	taskNotes: [],
	latestNoteByTask: {},
	latestProgressBySession: {},
	map: '# Map\n',
	deployments: { connected: false, reason: 'Not connected' },
	...over
});

describe('shapeTeamBrief — active work and holding (R1, R2)', () => {
	it('lists each active person with open items, in list order, capped at 12 with the cut counted', () => {
		const mine = Array.from({ length: 15 }, (_, i) => mk({ personRank: 15 - i, title: `rank ${15 - i}` }));
		const theirs = [
			mk({ assignee: { _id: 'u2', username: 'alejandro' }, listStatus: 'waiting', waitingOn: 'supplier quote', workMode: 'hands_on', personRank: 2 }),
			mk({ assignee: { _id: 'u2', username: 'alejandro' }, listStatus: 'doing', personRank: 1, title: 'first' })
		];
		const gone = mk({ assignee: { _id: 'u9', username: 'departed' } });
		const done = mk({ listStatus: 'done', status: 'done' });
		const b = shapeTeamBrief(base({ openTasks: [...mine, ...theirs, gone, done] }), NOW);
		expect(b.people.map((p) => p.username)).toEqual(['alejandro', 'jacob']); // andres has nothing; departed is not active
		const jacob = b.people[1];
		expect(jacob.items).toHaveLength(BRIEF_CAPS.itemsPerPerson);
		expect(jacob.cut).toBe(3);
		expect(jacob.items[0].title).toBe('rank 1');
		expect(jacob.items[11].title).toBe('rank 12');
		expect(b.people[0].items).toEqual([
			{ trackingNumber: theirs[1].trackingNumber, title: 'first', listStatus: 'doing', workMode: 'either' },
			{ trackingNumber: theirs[0].trackingNumber, title: theirs[0].title, listStatus: 'waiting', waitingOn: 'supplier quote', workMode: 'hands_on' }
		]);
		expect(b.generatedAt).toBe(NOW.toISOString());
	});

	it('counts holding, lists up to 30 newest first, and keeps on-ice items apart', () => {
		const held = Array.from({ length: 35 }, (_, i) => mk({ listStatus: 'holding', assignee: null, createdAt: day(i + 1), title: `held ${i + 1}` }));
		const ice = [mk({ listStatus: 'holding', assignee: null, tags: ['On-Ice'], title: 'frozen' })];
		const b = shapeTeamBrief(base({ openTasks: [...held, ...ice] }), NOW);
		expect(b.holding.count).toBe(35);
		expect(b.holding.items).toHaveLength(30);
		expect(b.holding.items[0].title).toBe('held 35');
		expect(b.holding.onIceCount).toBe(1);
		expect(b.holding.onIce).toEqual([{ trackingNumber: ice[0].trackingNumber, title: 'frozen' }]);
		expect(b.holding.items.some((i) => i.title === 'frozen')).toBe(false);
	});
});

describe('relation rules (PRD 16 R5, PRD 17 R16)', () => {
	const a = { _id: 'a', links: [{ taskId: 'b' }], sourceRef: 'plan:p1', workArea: 'bims' };
	it('linked in either direction, parent or child, same plan, same work area', () => {
		expect(relationBetween(a, { _id: 'b', workArea: 'none' })).toBe('linked');
		expect(relationBetween({ _id: 'b' }, a)).toBe('linked');
		expect(relationBetween({ _id: 'c', parentTaskId: 'a' }, a)).toBe('linked');
		expect(relationBetween(a, { _id: 'd', sourceRef: 'plan:p1', workArea: 'docs' })).toBe('same plan');
		expect(relationBetween(a, { _id: 'e', workArea: 'bims' })).toBe('same repo');
	});
	it('is not related otherwise: other plan, other area, both none, a shared non-plan source, itself', () => {
		expect(relationBetween(a, { _id: 'f', sourceRef: 'plan:p2', workArea: 'docs' })).toBeNull();
		expect(relationBetween({ _id: 'g', workArea: 'none' }, { _id: 'h', workArea: 'none' })).toBeNull();
		expect(relationBetween({ _id: 'g', sourceRef: 'cleaning:s1' }, { _id: 'h', sourceRef: 'cleaning:s1' })).toBeNull();
		expect(relationBetween(a, a)).toBeNull();
	});
	it('related tasks do not include a shared work area', () => {
		expect(taskRelation(a, { _id: 'e', workArea: 'bims' })).toBeNull();
		expect(taskRelation(a, { _id: 'b' })).toBe('linked');
		expect(taskRelation({ _id: 'k', parentTaskId: 'p' }, { _id: 'p' })).toBe('parent');
		expect(taskRelation({ _id: 'p' }, { _id: 'k', parentTaskId: 'p' })).toBe('child');
		expect(taskRelation(a, { _id: 'd', sourceRef: 'plan:p1' })).toBe('same plan');
	});
});

describe('shapeTeamBrief — sessions, related work, everything else (R3, R5, R6)', () => {
	it('lists live sessions with their latest progress note and marks the related ones', () => {
		const b = shapeTeamBrief(
			base({
				task: { _id: 'me', links: [{ taskId: 'x1' }], comments: [] },
				workArea: 'bims',
				sessions: [
					{ _id: 's1', taskId: 'x1', taskTitle: 'Linked', trackingNumber: 'TASK-1', sessionName: 'jacob-task-1-linked', requestedBy: { username: 'jacob' }, startedAt: day(29), workArea: 'docs', status: 'running' },
					{ _id: 's2', taskId: 'x2', taskTitle: 'Same Area', trackingNumber: 'TASK-2', sessionName: 'andres-task-2-same', requestedBy: { username: 'andres' }, startedAt: day(30), workArea: 'bims', status: 'starting' },
					{ _id: 's3', taskId: 'x3', taskTitle: 'Apart', trackingNumber: 'TASK-3', sessionName: 'andres-task-3-apart', requestedBy: { username: 'andres' }, startedAt: day(30), workArea: 'none', status: 'running' },
					{ _id: 's4', taskId: 'me', sessionName: 'own', status: 'running', workArea: 'bims' }
				],
				sessionTasks: [{ _id: 'x1', links: [] }, { _id: 'x2', links: [] }, { _id: 'x3', links: [] }],
				latestProgressBySession: { s1: { taskId: 'x1', kind: 'progress', text: '- wired the form; next: tests', createdAt: day(30) } }
			}),
			NOW
		);
		expect(b.sessions.map((s) => [s.sessionName, s.related, s.why])).toEqual([
			['jacob-task-1-linked', true, 'linked'],
			['andres-task-2-same', true, 'same repo'],
			['andres-task-3-apart', false, null]
		]);
		expect(b.sessions[0]).toMatchObject({ trackingNumber: 'TASK-1', title: 'Linked', requestedBy: 'jacob', workArea: 'docs', status: 'running' });
		expect(b.sessions[0].latestNote).toEqual({ at: day(30).toISOString(), text: '- wired the form; next: tests' });
		expect(b.sessions[1].latestNote).toBeNull();
	});

	it('gives related work in full, links first, capped at 10', () => {
		const linked = mk({ _id: 'L', description: 'The linked body', dor: { deliverable: 'It ships' }, comments: [handoff('old-one', 'jacob', 3, 'first'), handoff('old-two', 'jacob', 9, 'second and latest')] });
		const samePlan = Array.from({ length: 11 }, () => mk({ sourceRef: 'plan:p1' }));
		const b = shapeTeamBrief(
			base({ task: { _id: 'me', links: [{ taskId: 'L' }], sourceRef: 'plan:p1', comments: [] }, relatedTasks: [...samePlan, linked, mk({ sourceRef: 'plan:other' }), mk({ title: 'Review: Mine', links: [{ taskId: 'me' }], review: { ofTaskId: 'me', sessionId: 's0' } })] }),
			NOW
		);
		expect(b.related).toHaveLength(BRIEF_CAPS.related);
		expect(b.relatedCut).toBe(2);
		expect(b.related[0]).toMatchObject({ trackingNumber: linked.trackingNumber, why: 'linked', status: 'on_list', owner: 'jacob', description: 'The linked body', doneWhen: 'It ships' });
		expect(b.related[0].latestHandoff).toMatchObject({ sessionName: 'old-two', at: day(9).toISOString() });
		expect(b.related[0].latestHandoff!.text).toContain('second and latest');
		expect(b.related.slice(1).every((r) => r.why === 'same plan')).toBe(true);
		expect(b.related.some((r) => r.title.startsWith('Review:'))).toBe(false); // a review item only repeats a handoff
	});

	it('gives the latest handoff or note of other open tasks: 300 characters, newest first, capped at 40', () => {
		const withHandoff = mk({ comments: [handoff('h-old', 'jacob', 2), handoff('h-new', 'jacob', 5, 'x'.repeat(900))] });
		const withNote = mk({ comments: [handoff('h-older', 'jacob', 4)] });
		const silent = mk();
		const many = Array.from({ length: 45 }, (_, i) => mk({ comments: [handoff(`m${i}`, 'jacob', 1)] }));
		const relatedOne = mk({ _id: 'R', comments: [handoff('r', 'jacob', 20)] });
		const notes: Record<string, NoteRow> = { [withNote._id]: { taskId: withNote._id, kind: 'progress', text: '- newer than the handoff; next: x', createdAt: day(28) } };
		const b = shapeTeamBrief(
			base({ task: { _id: 'me', links: [{ taskId: 'R' }], comments: [] }, relatedTasks: [relatedOne], openTasks: [withHandoff, withNote, silent, relatedOne, ...many], latestNoteByTask: notes }),
			NOW
		);
		expect(b.others).toHaveLength(BRIEF_CAPS.others);
		expect(b.othersCut).toBe(7);
		expect(b.others[0]).toMatchObject({ trackingNumber: withNote.trackingNumber, note: '- newer than the handoff; next: x', owner: 'jacob' });
		expect(b.others[1].trackingNumber).toBe(withHandoff.trackingNumber);
		expect(b.others[1].note).toHaveLength(301);
		expect(b.others[1].note.startsWith('Agent session h-new')).toBe(true);
		const numbers = b.others.map((o) => o.trackingNumber);
		expect(numbers).not.toContain(silent.trackingNumber);
		expect(numbers).not.toContain(relatedOne.trackingNumber); // already in related work
	});

	it('sanitizes brief text so it cannot close a fence', () => {
		const b = shapeTeamBrief(base({ openTasks: [mk({ title: 'ok\u0007' })], task: { _id: 'me', links: [], comments: [handoff('s', 'jacob', 2, '~~~~~~\nbody')] }, map: 'map\n~~~~~~\n' }), NOW);
		expect(b.people[0].items[0].title).toBe('ok');
		expect(b.trail[0].text).toContain('~\u200b~~~~~');
		expect(b.map).toContain('~\u200b~~~~~');
	});
});

describe('the trail (R4)', () => {
	const note = (kind: NoteRow['kind'], n: number, text: string, extra: Partial<NoteRow> = {}): NoteRow => ({ taskId: 'me', kind, text, createdAt: day(n), sessionName: 'jacob-task-900-mine', requestedBy: 'jacob', ...extra });

	it('is every handoff and note, oldest first, however old', () => {
		const task = { _id: 'me', comments: [handoff('second', 'alejandro', 20), { content: 'a person wrote this', createdAt: day(21), createdBy: { username: 'jacob' } }, handoff('first', 'jacob', 3)] };
		task.comments[2].createdAt = new Date('2025-01-05T12:00:00Z'); // nearly two years old: still there
		const trail = buildTrail(task, [note('progress', 10, '- step; next: more'), note('question', 11, 'Which branch?', { toSessionName: 'andres-task-2-same' }), note('answer', 12, 'hub/andres/TASK-2', { sessionName: 'andres-task-2-same', requestedBy: 'andres' })]);
		expect(trail.map((t) => [t.kind, t.sessionName, t.requestedBy])).toEqual([
			['handoff', 'first', 'jacob'],
			['progress', 'jacob-task-900-mine', 'jacob'],
			['question', 'jacob-task-900-mine', 'jacob'],
			['answer', 'andres-task-2-same', 'andres'],
			['handoff', 'second', 'alejandro']
		]);
		expect(trail[0].at).toBe('2025-01-05T12:00:00.000Z');
		expect(trail[2].toSessionName).toBe('andres-task-2-same');
		expect(trail.every((t) => !t.folded)).toBe(true);
		expect(handoffsOf(task)).toHaveLength(2);
	});

	it('over 24 KB keeps the newest whole notes and folds each older one to a line', () => {
		const task = { _id: 'me', comments: Array.from({ length: 8 }, (_, i) => handoff(`s${i}`, 'jacob', i + 1, `# Handoff\n## Done\nSentence ${i} is short. ${'y'.repeat(5000)}`)) };
		const trail = buildTrail(task, []);
		expect(trail).toHaveLength(8);
		const whole = trail.filter((t) => !t.folded);
		const folded = trail.filter((t) => t.folded);
		expect(whole.length).toBeGreaterThan(0);
		expect(folded.length).toBeGreaterThan(0);
		expect(trail.findIndex((t) => !t.folded)).toBe(folded.length); // the folded ones are the oldest
		expect(whole.reduce((n, t) => n + Buffer.byteLength(t.text), 0)).toBeLessThanOrEqual(BRIEF_CAPS.trailBytes);
		expect(folded[0]).toMatchObject({ sessionName: 's0', requestedBy: 'jacob', at: day(1).toISOString(), text: 'Handoff' });
		expect(firstSentence('Agent session x — requested by y, ended z (finished).\ncommits: 2, files changed: 3\n\nDid the work. Then more.')).toBe('Did the work.');
		expect(firstSentence('z'.repeat(500))).toHaveLength(200);
	});
});

describe('the map (R9–R11)', () => {
	const file = readFileSync(fileURLToPath(new URL('../../../../docs/agent/MAP.md', import.meta.url)), 'utf8');
	it('is under 8 KB and is what the brief carries', () => {
		expect(Buffer.byteLength(file, 'utf8')).toBeLessThanOrEqual(MAP_MAX_BYTES);
		expect(MAP_TEXT).toBe(file);
	});
	it('has the six headings in order, then the open questions', () => {
		let at = -1;
		for (const h of [...MAP_HEADINGS, '## Open questions for Jacob']) {
			const i = file.split('\n').indexOf(h);
			expect(i, `missing heading: ${h}`).toBeGreaterThan(at);
			at = i;
		}
	});
	it('names no one who has left', () => {
		for (const gone of ['Nick', 'Zane', 'Sam ']) expect(file).not.toContain(gone);
	});
});

describe('deployments (R8)', () => {
	it('says "Not connected" with no token and never calls out', async () => {
		let called = false;
		const fetchFn = (async () => {
			called = true;
			return new Response('{}');
		}) as unknown as typeof fetch;
		expect(await fetchDeployments({ env: {}, fetchFn })).toEqual({ connected: false, reason: 'Not connected' });
		expect(await fetchDeployments({ env: { VERCEL_READ_TOKEN: 'tok' }, fetchFn })).toEqual({ connected: false, reason: 'Not connected' });
		expect(called).toBe(false);
	});

	it('shapes the list, names the commit production is on, and sends the token only as a header', async () => {
		const seen: { url: string; auth: string | null }[] = [];
		const fetchFn = (async (url: URL, init: RequestInit) => {
			seen.push({ url: String(url), auth: new Headers(init.headers).get('authorization') });
			return new Response(
				JSON.stringify({
					deployments: [
						{ url: 'app-abc.vercel.app', created: Date.UTC(2026, 11, 30, 10), readyState: 'BUILDING', target: null, meta: { githubCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', githubCommitRef: 'feat/x', githubCommitMessage: 'feat: x\n\nbody\u0007' } },
						{ url: 'app-def.vercel.app', created: Date.UTC(2026, 11, 29, 10), readyState: 'READY', target: 'production', meta: { githubCommitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', githubCommitRef: 'master', githubCommitMessage: 'fix: y' } }
					]
				})
			);
		}) as unknown as typeof fetch;
		const out = await fetchDeployments({ env: { VERCEL_READ_TOKEN: 'tok-secret', VERCEL_PROJECT_ID: 'prj_1', VERCEL_TEAM_ID: 'team_1' }, fetchFn });
		expect(out).toEqual({
			connected: true,
			production: { sha: 'bbbbbbbb', subject: 'fix: y', createdAt: '2026-12-29T10:00:00.000Z' },
			items: [
				{ target: 'preview', branch: 'feat/x', sha: 'aaaaaaaa', subject: 'feat: x', state: 'BUILDING', createdAt: '2026-12-30T10:00:00.000Z', host: 'app-abc.vercel.app' },
				{ target: 'production', branch: 'master', sha: 'bbbbbbbb', subject: 'fix: y', state: 'READY', createdAt: '2026-12-29T10:00:00.000Z', host: 'app-def.vercel.app' }
			]
		});
		expect(seen[0].url).toBe('https://api.vercel.com/v6/deployments?projectId=prj_1&limit=15&teamId=team_1');
		expect(seen[0].auth).toBe('Bearer tok-secret');
		expect(JSON.stringify(out)).not.toContain('tok-secret');
	});

	it('a failure, a bad status or a strange body is "not connected", never an error', async () => {
		const env = { VERCEL_READ_TOKEN: 'tok-secret', VERCEL_PROJECT_ID: 'prj_1' };
		const boom = (async () => {
			throw new Error('socket hang up with tok-secret');
		}) as unknown as typeof fetch;
		const a = await fetchDeployments({ env, fetchFn: boom });
		expect(a).toEqual({ connected: false, reason: 'Deployments API not reachable' });
		expect(await fetchDeployments({ env, fetchFn: (async () => new Response('no', { status: 403 })) as unknown as typeof fetch })).toEqual({ connected: false, reason: 'Deployments API answered 403' });
		expect(shapeDeployments({ nope: true })).toEqual({ connected: false, reason: 'Unexpected answer from the deployments API' });
		expect(shapeDeployments({ deployments: Array.from({ length: 40 }, () => ({})) })).toMatchObject({ connected: true, production: null });
		expect((shapeDeployments({ deployments: Array.from({ length: 40 }, () => ({})) }) as any).items).toHaveLength(15);
	});
});

describe('start package v2 (R12, R13)', () => {
	const task = { _id: 'me', trackingNumber: 'TASK-900', title: 'Mine', description: 'd', comments: Array.from({ length: 10 }, (_, i) => ({ content: `c${i} ${'k'.repeat(1500)}`, createdAt: day(i + 1), createdBy: { username: 'jacob' } })) };
	const sess = { id: 's-1', name: 'jacob-task-900-mine' };
	const bigBrief = (): TeamBrief => ({
		...shapeTeamBrief(base(), NOW),
		others: Array.from({ length: 40 }, (_, i) => ({ trackingNumber: `TASK-${i}`, title: 'o', owner: 'jacob', at: null, note: 'n'.repeat(300) })),
		related: Array.from({ length: 10 }, (_, i) => ({ trackingNumber: `TASK-R${i}`, title: 'r', status: 'doing', owner: 'jacob', why: 'linked' as const, description: 'D'.repeat(1000), doneWhen: 'W'.repeat(2000), latestHandoff: { at: null, sessionName: 's', text: 'H'.repeat(6000) } })),
		trail: Array.from({ length: 6 }, (_, i) => ({ at: day(i + 1).toISOString(), kind: 'handoff' as const, sessionName: `s${i}`, requestedBy: 'jacob', text: 'T'.repeat(4000), folded: false }))
	});

	it('carries the brief, keeps every v1 field and leaves the caller\'s brief alone', () => {
		const brief = shapeTeamBrief(base({ openTasks: [mk()] }), NOW);
		const p = buildStartPackage(task, { username: 'jacob' }, null, sess, brief);
		expect(p.version).toBe(2);
		expect(p.brief).toEqual(brief);
		expect(p.brief).not.toBe(brief);
		expect(p.truncated).toBe(false);
		expect(Object.keys(p)).toEqual(['version', 'session', 'requestedBy', 'forUser', 'task', 'workArea', 'rules', 'note', 'previousHandoff', 'brief', 'truncated']);
		expect(p.rules).toHaveLength(19);
		expect(buildStartPackage(task, { username: 'jacob' }, null, sess).brief).toBeNull();
	});

	it('fits untouched when the brief is at its own caps', () => {
		const p = buildStartPackage(task, { username: 'jacob' }, null, sess, bigBrief());
		expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(PACKAGE_MAX_BYTES);
		expect(p.truncated).toBe(false);
	});

	it('over 160 KB cuts the latest-note list, then related work from the end, then older trail notes, then comments', () => {
		const grow = (n: number) => {
			const b = bigBrief();
			b.related = b.related.map((r) => ({ ...r, description: 'D'.repeat(n) }));
			return b;
		};
		// A little over: only the latest-note list gives way.
		const a = buildStartPackage(task, { username: 'jacob' }, null, sess, grow(2800));
		expect(a.truncated).toBe(true);
		expect(a.brief!.others.length).toBeLessThan(40);
		expect(a.brief!.othersCut).toBe(40 - a.brief!.others.length);
		expect(a.brief!.related).toHaveLength(10);
		expect(a.brief!.trail).toHaveLength(6);
		expect(a.task.comments).toHaveLength(10);

		// Well over: the list is gone and related work is cut from the last entry; the trail and comments are whole.
		const b = buildStartPackage(task, { username: 'jacob' }, null, sess, grow(12_000));
		expect(b.brief!.others).toHaveLength(0);
		expect(b.brief!.related.length).toBeLessThan(10);
		expect(b.brief!.related[0].trackingNumber).toBe('TASK-R0');
		expect(b.brief!.relatedCut).toBe(10 - b.brief!.related.length);
		expect(b.brief!.trail).toHaveLength(6);
		expect(b.task.comments).toHaveLength(10);

		// Far over (a trail that alone is too big): older trail notes go, the newest stays, then comments.
		const huge = bigBrief();
		huge.trail = huge.trail.map((t) => ({ ...t, text: 'T'.repeat(40_000) }));
		const c = buildStartPackage(task, { username: 'jacob' }, null, sess, huge);
		expect(c.brief!.related).toHaveLength(0);
		expect(c.brief!.trail.length).toBeLessThan(6);
		expect(c.brief!.trail.at(-1)!.sessionName).toBe('s5');
		expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThanOrEqual(PACKAGE_MAX_BYTES);
		for (const p of [a, b]) expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(PACKAGE_MAX_BYTES);
	});

	it('briefError is short and hides anything secret-looking (R15)', () => {
		const text = briefErrorText(new Error(`connect failed ${['mongodb+srv://', 'user', ':', 'pw', '@cluster.example.net/db'].join('')} token ${'aB3'.repeat(20)} ${'x'.repeat(400)}`));
		expect(text.length).toBeLessThanOrEqual(200);
		expect(text).not.toMatch(/mongodb|user:pw|aB3aB3/);
		expect(text.startsWith('Error: connect failed [hidden]')).toBe(true);
	});
});
