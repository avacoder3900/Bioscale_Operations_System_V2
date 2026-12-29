// node --test scripts/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCommitMessage, cleanMessage, parseTrailers } from './validate-commit-msg.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const EMAIL = '12345+Quickj10@users.noreply.github.com';
const GOOD = `fix(list): keep done items on the list until midnight

Done items vanished as soon as they were ticked, so nobody could undo a slip.
They now stay in "Done today" until the lab-time day ends.

Task: TASK-123
Requested-by: jacob <${EMAIL}>
Co-authored-by: Jacob Quick <${EMAIL}>
Hub-Session: V1StGXR8_Z5jdHi6B-myT
`;
const errs = (msg, opts) => validateCommitMessage(msg, opts).errors.join('\n');

test('accepts the PRD format', () => {
	const r = validateCommitMessage(GOOD);
	assert.deepEqual(r.errors, []);
	assert.equal(r.ok, true);
});

test('accepts every allowed type and rejects others', () => {
	for (const t of ['feat', 'fix', 'docs', 'chore', 'refactor', 'test']) {
		assert.equal(validateCommitMessage(GOOD.replace(/^fix/, t)).ok, true, t);
	}
	assert.match(errs(GOOD.replace(/^fix/, 'perf')), /First line must be/);
	assert.match(errs(GOOD.replace(/^fix\(list\)/, 'fix')), /First line must be/);
	assert.match(errs(GOOD.replace(/^fix\(list\): /, 'fix(list):')), /First line must be/);
	assert.match(errs(GOOD.replace(/^fix\(list\)/, 'Fix(List)')), /First line must be/);
});

test('subject limit is 72 characters', () => {
	const at = GOOD.replace(/^.*\n/, `feat(list): ${'x'.repeat(72)}\n`);
	const over = GOOD.replace(/^.*\n/, `feat(list): ${'x'.repeat(73)}\n`);
	assert.equal(validateCommitMessage(at).ok, true);
	assert.match(errs(over), /Subject is 73 characters/);
});

test('second line must be blank; long body lines are refused, long URLs are not', () => {
	assert.match(errs(GOOD.replace('\n\nDone items', '\nDone items')), /second line must be blank/);
	assert.match(errs(GOOD.replace('Done items vanished', `${'word '.repeat(25)}`)), /wrap at 100/);
	assert.equal(validateCommitMessage(GOOD.replace('Done items vanished', `https://example.com/${'a'.repeat(120)}\nDone items vanished`)).ok, true);
});

test('each required trailer is required', () => {
	assert.match(errs(GOOD.replace(/^Task:.*\n/m, '')), /Missing trailer "Task:"/);
	assert.match(errs(GOOD.replace(/^Requested-by:.*\n/m, '')), /Missing trailer "Requested-by:"/);
	assert.match(errs(GOOD.replace(/^Co-authored-by:.*\n/m, '')), /Missing trailer "Co-authored-by:"/);
	assert.match(errs(GOOD.replace(/^Hub-Session:.*\n/m, '')), /Missing trailer "Hub-Session:"/);
	assert.match(errs('fix(list): no trailers at all\n\nJust a body.\n'), /No trailer block/);
	assert.match(errs('fix(list): header only\n'), /No trailer block/);
});

test('trailers must be the last paragraph', () => {
	const moved = GOOD.trimEnd() + '\n\nAn afterthought paragraph.\n';
	assert.match(errs(moved), /No trailer block/);
});

test('task must be a tracking number', () => {
	assert.match(errs(GOOD.replace('TASK-123', 'the list thing')), /not a tracking number/);
	assert.match(errs(GOOD.replace('TASK-123', 'task-123')), /not a tracking number/);
	assert.equal(validateCommitMessage(GOOD.replace('TASK-123', 'TASK-1042')).ok, true);
});

test('requester must be a username with a GitHub noreply address, and be the co-author', () => {
	assert.match(errs(GOOD.replace(`jacob <${EMAIL}>`, 'jacob')), /must be "<BIMS username> <email>"/);
	assert.match(errs(GOOD.replace(`jacob <${EMAIL}>`, `Jacob Quick <${EMAIL}>`)), /BIMS username \(no spaces\)/);
	assert.match(errs(GOOD.replaceAll(EMAIL, 'jacob@example.com')), /GitHub noreply address/);
	assert.equal(validateCommitMessage(GOOD.replaceAll(EMAIL, 'jacob@example.com'), { allowAnyEmail: true }).ok, true);
	assert.equal(validateCommitMessage(GOOD.replaceAll(EMAIL, 'Quickj10@users.noreply.github.com')).ok, true);
	const other = GOOD.replace(`Jacob Quick <${EMAIL}>`, 'Someone Else <999+other@users.noreply.github.com>');
	assert.match(errs(other), /requester must be the co-author/);
	const both = GOOD.replace('Hub-Session:', 'Co-authored-by: Someone Else <999+other@users.noreply.github.com>\nHub-Session:');
	assert.equal(validateCommitMessage(both).ok, true);
});

test('order, spelling and duplicates', () => {
	const swapped = GOOD.replace(/^(Task:.*\n)(Requested-by:.*\n)/m, '$2$1');
	assert.match(errs(swapped), /in this order/);
	assert.match(errs(GOOD.replace('Co-authored-by:', 'Co-Authored-By:')), /Write "Co-authored-by:" exactly/);
	assert.match(errs(GOOD.replace('Task: TASK-123\n', 'Task: TASK-123\nTask: TASK-124\n')), /appears 2 times/);
	assert.equal(validateCommitMessage(GOOD.replace('Task:', 'Signed-off-by: A B <a@b.co>\nTask:')).ok, true);
});

test('trailers must match the session the runner started', () => {
	const expect = { sessionId: 'V1StGXR8_Z5jdHi6B-myT', task: 'TASK-123', requestedBy: 'jacob' };
	assert.equal(validateCommitMessage(GOOD, { expect }).ok, true);
	assert.match(errs(GOOD, { expect: { ...expect, sessionId: 'another-session-id' } }), /does not match this session/);
	assert.match(errs(GOOD, { expect: { ...expect, task: 'TASK-9' } }), /does not match this session's task/);
	assert.match(errs(GOOD, { expect: { ...expect, requestedBy: 'alejandro' } }), /person who started this session/);
});

test('git comments and the scissors section are ignored; merge headers skip only the header rule', () => {
	const withComments = GOOD + '# Please enter the commit message\n# ------------------------ >8 ------------------------\ndiff --git a/x b/x\n+ a very long diff line '.padEnd(400, 'x') + '\n';
	assert.equal(validateCommitMessage(withComments).ok, true);
	assert.equal(cleanMessage('\n\n# c\nfix(a): b\n\n').length, 1);
	assert.equal(parseTrailers(['fix(a): b']).trailers.length, 0);
	const merge = GOOD.replace(/^.*\n/, "Merge branch 'master' into hub/jacob/TASK-123\n");
	assert.equal(validateCommitMessage(merge).ok, true);
	assert.match(errs("Merge branch 'master' into hub/jacob/TASK-123\n"), /No trailer block/);
	assert.match(errs(''), /empty/);
});

// ---- the hook, in a throwaway repository

function scratchRepo() {
	const dir = mkdtempSync(join(tmpdir(), 'commit-msg-hook-'));
	const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	git('init', '-q', '-b', 'master');
	git('config', 'user.name', 'Hook Test');
	git('config', 'user.email', 'hook-test@example.invalid');
	git('config', 'commit.gpgsign', 'false');
	git('config', 'core.hooksPath', join(HERE, 'hooks'));
	const commit = (msg, env = {}) => {
		writeFileSync(join(dir, 'f.txt'), String(Math.random()));
		git('add', 'f.txt');
		const clean = { ...process.env };
		for (const k of ['HUB_SESSION_ID', 'HUB_TASK', 'HUB_REQUESTED_BY', 'HUB_COMMIT_VALIDATOR', 'HUB_COMMIT_ALLOW_ANY_EMAIL']) delete clean[k];
		return spawnSync('git', ['commit', '-q', '-m', msg], {
			cwd: dir,
			encoding: 'utf8',
			env: { ...clean, HUB_COMMIT_VALIDATOR: join(HERE, 'validate-commit-msg.mjs'), ...env }
		});
	};
	return { dir, git, commit };
}

test('hook: people are exempt, sessions are checked', () => {
	const { dir, git, commit } = scratchRepo();
	try {
		assert.equal(commit('whatever, pushed by a person on master').status, 0, 'person on master');
		git('checkout', '-q', '-b', 'feat/thing');
		assert.equal(commit('wip').status, 0, 'person on feat/');
		git('checkout', '-q', '-b', 'hub/prototype');
		assert.equal(commit('wip on the prototype branch').status, 0, 'hub/prototype is not a session branch');

		git('checkout', '-q', '-b', 'hub/jacob/TASK-123');
		const bad = commit('wip');
		assert.equal(bad.status, 1, 'session branch, bad message');
		assert.match(bad.stderr, /Commit refused/);
		assert.equal(commit(GOOD).status, 0, 'session branch, good message');

		git('checkout', '-q', 'master');
		const badEnv = commit('wip', { HUB_SESSION_ID: 'V1StGXR8_Z5jdHi6B-myT' });
		assert.equal(badEnv.status, 1, 'session env, bad message');
		assert.equal(commit(GOOD, { HUB_SESSION_ID: 'V1StGXR8_Z5jdHi6B-myT' }).status, 0);
		assert.equal(commit(GOOD, { HUB_SESSION_ID: 'some-other-session' }).status, 1, 'wrong session id');

		git('config', 'hub.session', 'true');
		assert.equal(commit('wip').status, 1, 'hub.session config');
		const missing = commit(GOOD, { HUB_COMMIT_VALIDATOR: join(dir, 'nope.mjs') });
		assert.equal(missing.status, 1, 'fails closed when the validator is missing');
		assert.match(missing.stderr, /validator is missing/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- the branch rule text (PRD 10 R8): one text, identical in both instruction files

test('AGENTS.md and CLAUDE.md carry the identical branch-and-commit section', () => {
	const block = (file) => {
		const text = readFileSync(join(HERE, '..', file), 'utf8');
		const m = /<!-- hub:branches-and-commits:start[^>]*-->\n([\s\S]*?)<!-- hub:branches-and-commits:end -->/.exec(text);
		assert.ok(m, `${file} has the marked section`);
		return m[1];
	};
	const a = block('AGENTS.md');
	assert.equal(a, block('CLAUDE.md'));
	assert.match(a, /\*\*Owners \(Jacob, Alejandro\)\*\* may push to `master` directly\./);
	assert.match(a, /Never deploy from a local machine/);
	const agents = readFileSync(join(HERE, '..', 'AGENTS.md'), 'utf8');
	assert.doesNotMatch(agents, /merge to `dev`/);
	assert.doesNotMatch(agents, /Never merge directly to `main`/);
});
