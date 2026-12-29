#!/usr/bin/env node
// Commit message check for commits made by hub agent sessions (PRD 10, R11–R13).
//
//   <type>(<area>): <subject, ≤ 72 chars>      type: feat | fix | docs | chore | refactor | test
//
//   <body: what changed and why, wrapped at 100>
//
//   Task: TASK-123
//   Requested-by: jacob <12345+Quickj10@users.noreply.github.com>
//   Co-authored-by: Jacob Quick <12345+Quickj10@users.noreply.github.com>
//   Hub-Session: <agent_sessions._id>
//
// Usage:
//   node scripts/validate-commit-msg.mjs <message-file>            # exit 0 = ok, 1 = rejected
//   node scripts/validate-commit-msg.mjs --allow-any-email <file>  # prototype: no GitHub noreply address yet
//
// When these environment variables are set (the runner sets them in a session), the trailers must
// match them: HUB_SESSION_ID → Hub-Session, HUB_TASK → Task, HUB_REQUESTED_BY → Requested-by username.
//
// This checks SESSION commits only. People committing by hand are not checked: scripts/hooks/commit-msg
// calls this file only inside a session (see that file for how a session is recognised).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TYPES = ['feat', 'fix', 'docs', 'chore', 'refactor', 'test'];
export const SUBJECT_MAX = 72;
export const BODY_MAX = 100;
/** Order required by R11. Other trailers (e.g. Signed-off-by) may appear anywhere among them. */
export const TRAILER_ORDER = ['task', 'requested-by', 'co-authored-by', 'hub-session'];

const HEADER_RE = new RegExp(`^(${TYPES.join('|')})\\(([a-z0-9][a-z0-9._/-]*)\\): (\\S.*)$`);
const AUTO_HEADER_RE = /^(Merge |Revert "|fixup! |squash! |amend! )/;
const TASK_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const SESSION_RE = /^[A-Za-z0-9_-]{6,}$/;
const EMAIL_RE = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
const NOREPLY_RE = /^(\d+\+)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(\[bot\])?@users\.noreply\.github\.com$/i;
const TRAILER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/;
const PERSON_RE = /^(.+?)\s*<([^<>]+)>$/;

/** Drop what git drops: everything below the scissors line, and `#` comment lines. */
export function cleanMessage(raw) {
	const lines = String(raw).replace(/\r\n/g, '\n').split('\n');
	const cut = lines.findIndex((l) => /^# -{24} >8 -{24}$/.test(l));
	const kept = (cut >= 0 ? lines.slice(0, cut) : lines).filter((l) => !l.startsWith('#'));
	while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
	while (kept.length && kept[0].trim() === '') kept.shift();
	return kept.map((l) => l.replace(/\s+$/, ''));
}

/** The last paragraph, if every line of it is `Key: value`. Returns [{ key, name, value }] or []. */
export function parseTrailers(lines) {
	let start = lines.length;
	while (start > 0 && lines[start - 1].trim() !== '') start--;
	if (start === 0) return { trailers: [], bodyEnd: lines.length }; // one paragraph only: that is the header
	const block = lines.slice(start);
	const trailers = [];
	for (const line of block) {
		const m = TRAILER_LINE_RE.exec(line);
		if (!m) return { trailers: [], bodyEnd: lines.length };
		trailers.push({ key: m[1].toLowerCase(), name: m[1], value: m[2].trim() });
	}
	return { trailers, bodyEnd: start - 1 };
}

export function validateCommitMessage(raw, opts = {}) {
	const { allowAnyEmail = false, expect = {} } = opts;
	const errors = [];
	const warnings = [];
	const lines = cleanMessage(raw);
	if (lines.length === 0) return { ok: false, errors: ['The commit message is empty.'], warnings };

	// Header
	const header = lines[0];
	if (!AUTO_HEADER_RE.test(header)) {
		const m = HEADER_RE.exec(header);
		if (!m) {
			errors.push(`First line must be "<type>(<area>): <subject>" with type one of ${TYPES.join(', ')} and a lower-case area, e.g. "fix(list): keep done items for the day". Got: "${header}"`);
		} else if (m[3].length > SUBJECT_MAX) {
			errors.push(`Subject is ${m[3].length} characters; the limit is ${SUBJECT_MAX}.`);
		}
	}
	if (lines.length > 1 && lines[1].trim() !== '') errors.push('The second line must be blank.');

	// Trailers
	const { trailers, bodyEnd } = parseTrailers(lines);
	const get = (key) => trailers.filter((t) => t.key === key);
	const one = (key, label) => {
		const found = get(key);
		if (found.length === 0) errors.push(`Missing trailer "${label}:" in the last paragraph.`);
		else if (found.length > 1) errors.push(`Trailer "${label}:" appears ${found.length} times; it must appear once.`);
		return found.length === 1 ? found[0].value : null;
	};
	if (trailers.length === 0) {
		errors.push('No trailer block. The message must end with a paragraph of "Task:", "Requested-by:", "Co-authored-by:" and "Hub-Session:" lines.');
	}

	const task = one('task', 'Task');
	if (task !== null) {
		if (!TASK_RE.test(task)) errors.push(`"Task: ${task}" is not a tracking number like TASK-123.`);
		else if (expect.task && expect.task !== task) errors.push(`"Task: ${task}" does not match this session's task ${expect.task}.`);
	}

	const checkEmail = (label, email) => {
		if (!EMAIL_RE.test(email)) errors.push(`${label} has no valid email address in <…>.`);
		else if (!allowAnyEmail && !NOREPLY_RE.test(email)) {
			errors.push(`${label} must use the person's GitHub noreply address (<id>+<login>@users.noreply.github.com), not "${email}". Set it in BIMS → Account.`);
		}
	};

	let requesterEmail = null;
	const requested = one('requested-by', 'Requested-by');
	if (requested !== null) {
		const m = PERSON_RE.exec(requested);
		if (!m) errors.push(`"Requested-by: ${requested}" must be "<BIMS username> <email>".`);
		else {
			const username = m[1].trim();
			requesterEmail = m[2].trim();
			if (/\s/.test(username)) errors.push(`"Requested-by" must start with the BIMS username (no spaces), got "${username}".`);
			if (expect.requestedBy && expect.requestedBy !== username) errors.push(`"Requested-by: ${username}" does not match the person who started this session (${expect.requestedBy}).`);
			checkEmail('Requested-by', requesterEmail);
		}
	}

	const coauthors = get('co-authored-by');
	if (trailers.length && coauthors.length === 0) errors.push('Missing trailer "Co-authored-by:" naming the person who asked for the work.');
	const coEmails = [];
	for (const c of coauthors) {
		const m = PERSON_RE.exec(c.value);
		if (!m || !m[1].trim()) errors.push(`"Co-authored-by: ${c.value}" must be "Full Name <email>".`);
		else {
			coEmails.push(m[2].trim().toLowerCase());
			checkEmail('Co-authored-by', m[2].trim());
		}
	}
	if (requesterEmail && coEmails.length && !coEmails.includes(requesterEmail.toLowerCase())) {
		errors.push('No "Co-authored-by:" line has the same email address as "Requested-by:". The requester must be the co-author.');
	}

	const session = one('hub-session', 'Hub-Session');
	if (session !== null) {
		if (!SESSION_RE.test(session)) errors.push(`"Hub-Session: ${session}" is not a session id.`);
		else if (expect.sessionId && expect.sessionId !== session) errors.push(`"Hub-Session: ${session}" does not match this session (${expect.sessionId}).`);
	}

	// Order (first occurrence of each required trailer)
	const positions = TRAILER_ORDER.map((k) => trailers.findIndex((t) => t.key === k));
	if (positions.every((p) => p >= 0) && positions.some((p, i) => i > 0 && p < positions[i - 1])) {
		errors.push('Trailers must be in this order: Task, Requested-by, Co-authored-by, Hub-Session.');
	}
	for (const t of trailers) {
		const canonical = { task: 'Task', 'requested-by': 'Requested-by', 'co-authored-by': 'Co-authored-by', 'hub-session': 'Hub-Session' }[t.key];
		if (canonical && t.name !== canonical) errors.push(`Write "${canonical}:" exactly (found "${t.name}:"); GitHub and git only recognise this spelling.`);
	}

	// Body
	const body = lines.slice(2, Math.max(2, bodyEnd));
	if (body.every((l) => l.trim() === '') && !AUTO_HEADER_RE.test(header)) {
		warnings.push('No body. Say what changed and why.');
	}
	body.forEach((l, i) => {
		if (l.length > BODY_MAX && /\s/.test(l.trim())) errors.push(`Body line ${i + 3} is ${l.length} characters; wrap at ${BODY_MAX}.`);
	});

	return { ok: errors.length === 0, errors, warnings };
}

function main(argv) {
	const args = argv.slice(2);
	const allowAnyEmail = args.includes('--allow-any-email') || process.env.HUB_COMMIT_ALLOW_ANY_EMAIL === '1';
	const file = args.find((a) => !a.startsWith('--'));
	if (!file) {
		console.error('usage: node scripts/validate-commit-msg.mjs [--allow-any-email] <commit-message-file>');
		return 2;
	}
	const result = validateCommitMessage(readFileSync(file, 'utf8'), {
		allowAnyEmail,
		expect: {
			sessionId: process.env.HUB_SESSION_ID || undefined,
			task: process.env.HUB_TASK || undefined,
			requestedBy: process.env.HUB_REQUESTED_BY || undefined
		}
	});
	for (const w of result.warnings) console.error(`commit message: note: ${w}`);
	if (result.ok) return 0;
	console.error('Commit refused: the message does not follow the hub session format (docs/hub/code-flow-setup.md, "Commit messages").');
	for (const e of result.errors) console.error(`  - ${e}`);
	return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(main(process.argv));
}
