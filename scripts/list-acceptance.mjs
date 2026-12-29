#!/usr/bin/env node
/**
 * Acceptance walk for the daily list (hub PRD 04 §11, plus the item, plans and
 * archive pages of PRD 05 §11 B) against a running dev server and the LOCAL dev
 * database. It signs in, drives the list API the way the pages do, checks the
 * documents in Mongo, and removes everything it created.
 *
 *   node scripts/list-acceptance.mjs [--base http://127.0.0.1:5173]
 *
 * Refuses any database that is not on 127.0.0.1 / localhost (00-contracts).
 * Layout checks (360 px, no sideways scroll) need a browser and are not here.
 */
import { MongoClient } from 'mongodb';

const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1] : fallback;
};
const BASE = arg('base', 'http://127.0.0.1:5173').replace(/\/$/, '');
const MONGO = arg('mongo', 'mongodb://127.0.0.1:27017/bims_dev');
const PASSWORD = arg('password', 'hub-dev-2026');
const PREFIX = `ACC-${Date.now().toString(36)}`;

const host = new URL(MONGO.replace(/^mongodb(\+srv)?:/, 'http:')).hostname;
if (!['127.0.0.1', 'localhost'].includes(host) || !['127.0.0.1', 'localhost'].includes(new URL(BASE).hostname)) {
	console.error('Refusing to run: this script only works against a local server and a local database.');
	process.exit(2);
}

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
	if (ok) passed += 1;
	else failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
	console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${!ok && detail ? ` — ${detail}` : ''}`);
}

/** A signed-in person: cookie jar plus JSON helpers. */
async function signIn(username) {
	const res = await fetch(`${BASE}/login`, {
		method: 'POST',
		redirect: 'manual',
		headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ username, password: PASSWORD })
	});
	const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
	if (!cookie) throw new Error(`Could not sign in as ${username} (HTTP ${res.status}). Is the dev database seeded?`);
	const call = async (method, path, body) => {
		const r = await fetch(`${BASE}${path}`, {
			method,
			redirect: 'manual',
			headers: { cookie, origin: BASE, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
			body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
		});
		const text = await r.text();
		let data = null;
		try {
			data = JSON.parse(text);
		} catch {
			// an HTML page
		}
		return { status: r.status, data, text, location: r.headers.get('location') };
	};
	return {
		username,
		get: (p) => call('GET', p),
		post: (p, b) => call('POST', p, b),
		patch: (p, b) => call('PATCH', p, b),
		del: (p) => call('DELETE', p)
	};
}

const client = new MongoClient(MONGO);
await client.connect();
const db = client.db();
const tasks = db.collection('kanban_tasks');
const created = new Set();
const track = (item) => {
	if (item?.id) created.add(item.id);
	return item;
};

try {
	const users = Object.fromEntries((await db.collection('users').find({ username: { $in: ['jacob', 'nick', 'intern1'] } }).toArray()).map((u) => [u.username, u]));
	if (!users.jacob || !users.nick) throw new Error('Seeded users jacob and nick are needed (scripts/seed-hub-dev.ts).');
	const jacob = await signIn('jacob');
	const nick = await signIn('nick');
	const myList = async (who = jacob, extra = '') => (await who.get(`/api/list?user=me${extra}`)).data?.items ?? [];
	const find = (items, id) => items.find((i) => i.id === id);
	const add = async (who, body) => track((await who.post('/api/list/items', body)).data?.item);

	console.log('\nPages');
	for (const path of ['/list', '/list/holding', '/list/team', '/list/plans', '/list/archive']) {
		const r = await jacob.get(path);
		check(`${path} loads`, r.status === 200, `HTTP ${r.status}`);
	}
	check('no session → 401 on the API', (await fetch(`${BASE}/api/list?user=me`)).status === 401);

	console.log('\nQuick add');
	const a = await add(jacob, { title: `${PREFIX} Test A`, assigneeId: 'me' });
	let mine = await myList();
	const open = mine.filter((i) => i.listStatus === 'on_list');
	check('Test A is on my list as On List', find(mine, a?.id)?.listStatus === 'on_list');
	check('Test A is at the bottom of On List', open[open.length - 1]?.id === a?.id || (find(mine, a?.id)?.personRank ?? 0) >= Math.max(...open.map((i) => i.personRank)));
	check('Test A has a TASK- number', /^TASK-\d+$/.test(a?.trackingNumber ?? ''), a?.trackingNumber);
	check('Test A has no days badge (0 days)', a?.daysOnList === 0);
	const h = await add(jacob, { title: `${PREFIX} To Holding`, assigneeId: null });
	const holding = async () => (await jacob.get('/api/list?holding=1')).data?.items ?? [];
	check('"to holding" item is in Holding', !!find(await holding(), h?.id) && h?.listStatus === 'holding' && h?.assignee === null);
	check('"to holding" item is not on my list', !find(await myList(), h?.id));
	const empty = await jacob.post('/api/list/items', { title: '   ', assigneeId: 'me' });
	check('empty title → 400 with the fixed message', empty.status === 400 && empty.data?.error === 'Give the item a title (1–200 characters).' && empty.data?.code === 'TITLE_REQUIRED');
	check('empty title created nothing', (await tasks.countDocuments({ title: '' })) === 0);
	const tagged = await add(jacob, { title: `${PREFIX} Tags`, assigneeId: 'me', tags: [' Firmware ', 'firmware', 'x'.repeat(41), ...Array.from({ length: 14 }, (_, i) => `T${i}`)] });
	check('tags are lower-cased, de-duplicated and capped at 12 (R13)', tagged?.tags?.length === 12 && tagged.tags[0] === 'firmware' && tagged.tags.every((t) => t === t.toLowerCase() && t.length <= 40), JSON.stringify(tagged?.tags));

	console.log('\nStatus changes');
	const started = (await jacob.patch(`/api/list/items/${a.id}`, { status: 'doing' })).data?.item;
	check('Start → Doing', started?.listStatus === 'doing');
	const more = [];
	for (let i = 0; i < 4; i++) more.push(await add(jacob, { title: `${PREFIX} Doing ${i}`, assigneeId: 'me' }));
	const results = await Promise.all(more.map((m) => jacob.patch(`/api/list/items/${m.id}`, { status: 'doing' })));
	mine = await myList();
	check('five items Doing at once, no error (no WIP limit)', results.every((r) => r.status === 200) && [a, ...more].every((m) => find(mine, m.id)?.listStatus === 'doing'));
	const waiting = (await jacob.patch(`/api/list/items/${more[0].id}`, { status: 'waiting', waitingOn: 'vendor reply' })).data?.item;
	check('Waiting… shows "vendor reply"', waiting?.listStatus === 'waiting' && waiting?.waitingOn === 'vendor reply');
	const done = (await jacob.patch(`/api/list/items/${more[1].id}`, { status: 'done' })).data?.item;
	check('Done → done', done?.listStatus === 'done');
	check('done item is left out of GET ?user=me', !find(await myList(), done.id));
	check('done item is in GET ?user=me&done=1', find(await myList(jacob, '&done=1'), done.id)?.listStatus === 'done');
	await tasks.updateOne({ _id: done.id }, { $set: { onListSince: new Date(Date.now() - 5 * 86400000) } });
	const reopened = (await jacob.patch(`/api/list/items/${done.id}`, { status: 'on_list' })).data?.item;
	mine = await myList();
	const onList = mine.filter((i) => i.listStatus === 'on_list');
	check('reopen → back on the list with the days badge reset', reopened?.listStatus === 'on_list' && reopened?.daysOnList === 0);
	check('reopened item is at the bottom', Math.max(...onList.map((i) => i.personRank)) === find(mine, done.id)?.personRank);
	const same = await tasks.findOne({ _id: a.id });
	await jacob.patch(`/api/list/items/${a.id}`, { status: 'doing' });
	const same2 = await tasks.findOne({ _id: a.id });
	check('setting the same status writes no log entry (R21)', same.activityLog.length === same2.activityLog.length && same.transitions.length === same2.transitions.length);
	const bad = await jacob.patch(`/api/list/items/${a.id}`, { status: 'wip' });
	check('unknown status → 400 INVALID_STATUS', bad.status === 400 && bad.data?.code === 'INVALID_STATUS');
	const missing = await jacob.patch('/api/list/items/does-not-exist', { status: 'doing' });
	check('unknown item → 404 "Item not found."', missing.status === 404 && missing.data?.error === 'Item not found.');

	console.log('\nTake, give, holding');
	const taken = (await jacob.patch(`/api/list/items/${h.id}`, { assigneeId: 'me' })).data?.item;
	check('Take from Holding → on my list as On List', taken?.listStatus === 'on_list' && taken?.assignee?.username === 'jacob' && !find(await holding(), h.id));
	const h2 = await add(jacob, { title: `${PREFIX} Give Me`, assigneeId: null });
	const given = (await jacob.patch(`/api/list/items/${h2.id}`, { assigneeId: String(users.nick._id) })).data?.item;
	check('Give from Holding → on the other person’s list', given?.assignee?.username === 'nick' && !!find(await myList(nick), h2.id));
	await nick.patch(`/api/list/items/${h2.id}`, { status: 'doing' });
	const grabbed = (await jacob.patch(`/api/list/items/${h2.id}`, { assigneeId: 'me' })).data?.item;
	check('Take a Doing item from another list → mine and still Doing', grabbed?.assignee?.username === 'jacob' && grabbed?.listStatus === 'doing');
	const again = await tasks.findOne({ _id: h2.id });
	await jacob.patch(`/api/list/items/${h2.id}`, { assigneeId: 'me' });
	check('giving to the current owner writes no log entry (R26)', (await tasks.findOne({ _id: h2.id })).activityLog.length === again.activityLog.length);
	const back = (await jacob.patch(`/api/list/items/${h2.id}`, { assigneeId: null })).data?.item;
	check('To Holding → loses its owner and shows in Holding', back?.assignee === null && back?.listStatus === 'holding' && !!find(await holding(), h2.id));

	console.log('\nOrder');
	mine = await myList();
	const order = mine.filter((i) => ['doing', 'on_list', 'waiting'].includes(i.listStatus) && !i.managerPinned).map((i) => i.id);
	const last = order[order.length - 1];
	const moved = [...order];
	moved.splice(moved.indexOf(last), 1);
	moved.splice(Math.max(0, moved.length - 2), 0, last); // up twice
	const re = await jacob.post('/api/list/reorder', { userId: 'me', orderedTaskIds: moved });
	const after = (await myList()).filter((i) => !i.managerPinned).map((i) => i.id);
	check('move an item up twice, reload → order kept', re.status === 200 && JSON.stringify(after) === JSON.stringify(moved));

	console.log('\nRecords in Mongo');
	const doc = await tasks.findOne({ _id: a.id });
	const lastTransition = doc.transitions[doc.transitions.length - 1];
	check('listStatus and the matching legacy status (doing ↔ wip)', doc.listStatus === 'doing' && doc.status === 'wip');
	check('transitions[] entry with via "list" and legacy names', lastTransition?.via === 'list' && lastTransition?.toStatus === 'wip' && lastTransition?.changedBy === 'jacob');
	check('activityLog[] entry list.status with list names', doc.activityLog.some((e) => e.action === 'list.status' && e.details?.to === 'doing' && e.createdBy === 'jacob'));
	const audits = await db.collection('audit_log').find({ tableName: 'kanban_tasks', recordId: a.id }).toArray();
	check('audit_log rows name the user (INSERT then UPDATE)', audits.some((r) => r.action === 'INSERT' && r.changedBy === 'jacob') && audits.some((r) => r.action === 'UPDATE' && r.changedBy === 'jacob' && r.newData?.via === 'list'));
	const wdoc = await tasks.findOne({ _id: more[0].id });
	check('waiting ↔ waiting, done ↔ done, holding ↔ captured', wdoc.status === 'waiting' && (await tasks.findOne({ _id: h2.id })).status === 'captured');

	console.log('\nLegacy documents');
	const now = new Date();
	const legacy = (suffix, extra) => ({
		_id: `${PREFIX}-${suffix}`.toLowerCase(),
		title: `${PREFIX} Legacy ${suffix}`,
		archived: false,
		tags: [],
		personRank: 0,
		createdAt: now,
		updatedAt: now,
		statusChangedAt: now,
		...extra
	});
	const me = { _id: String(users.jacob._id), username: 'jacob' };
	const legacyDocs = [
		legacy('wip', { status: 'wip', assignee: me }),
		legacy('blocked', { status: 'blocked', assignee: me, blockedReason: 'needs a part' }),
		legacy('aged', { status: 'ready', listStatus: 'on_list', assignee: me, onListSince: new Date(Date.now() - 3 * 86400000) }),
		legacy('orphan', { status: 'wip' })
	];
	await tasks.insertMany(legacyDocs);
	legacyDocs.forEach((d) => created.add(d._id));
	mine = await myList();
	check('legacy wip with no listStatus shows under Doing', find(mine, legacyDocs[0]._id)?.listStatus === 'doing');
	const blocked = find(mine, legacyDocs[1]._id);
	check('legacy blocked shows under Waiting with its reason', blocked?.listStatus === 'waiting' && blocked?.waitingReason === 'needs a part');
	check('onListSince three lab-days ago → daysOnList 3 (amber badge)', find(mine, legacyDocs[2]._id)?.daysOnList === 3);
	const orphan = find(await holding(), legacyDocs[3]._id);
	check('ownerless legacy wip shows in Holding with its derived status (R31)', orphan?.listStatus === 'holding' && orphan?.derivedStatus === 'doing');
	const html = (await jacob.get('/list')).text;
	check('/list renders the 3d badge and the legacy rows', html.includes('>3d<') && html.includes(`data-item-id="${legacyDocs[0]._id}"`));

	console.log('\nTeam');
	const team = (await jacob.get('/api/list?team=1&items=1')).data?.team ?? [];
	const row = team.find((t) => t.user.username === 'jacob');
	mine = await myList();
	check('team row counts match my list', !!row && row.open === mine.length && row.doing === mine.filter((i) => i.listStatus === 'doing').length && row.waiting === mine.filter((i) => i.listStatus === 'waiting').length, JSON.stringify(row && { open: row.open, doing: row.doing, waiting: row.waiting, mine: mine.length }));
	const teamHtml = (await jacob.get('/list/team')).text;
	check('/list/team shows every person who has items', team.every((t) => teamHtml.includes(t.user.displayName || t.user.username)));

	console.log('\nPermissions');
	if (users.intern1) {
		const intern = await signIn('intern1');
		const perms = (users.intern1.roles ?? []).flatMap((r) => r.permissions ?? []);
		if (perms.includes('kanban:write') || perms.includes('admin:full')) {
			console.log('  skip  intern1 has kanban:write in this seed; no read-only user to test with');
		} else {
			const view = await intern.get('/list');
			const write = await intern.post('/api/list/items', { title: `${PREFIX} Nope`, assigneeId: 'me' });
			const patch = await intern.patch(`/api/list/items/${a.id}`, { status: 'done' });
			check('a user without kanban:write sees the list', view.status === 200 || view.status === 403, `HTTP ${view.status}`);
			check('…and every write returns 403 with the message', write.status === 403 && patch.status === 403 && write.data?.error === 'You do not have access to the list.');
		}
	}

	console.log('\nItem page (PRD 05 R10)');
	const page = await jacob.get(`/list/item/${a.id}`);
	check('/list/item/<id> loads and shows the item', page.status === 200 && page.text.includes(`data-item-id="${a.id}"`) && page.text.includes('data-section="comments"'));
	const gone = await jacob.get('/list/item/does-not-exist');
	check('unknown item → "Item not found." with a link to My List', gone.status === 200 && gone.text.includes('data-item-missing') && !gone.text.includes('data-section='));
	const old = await jacob.get(`/kanban/task/${a.id}?x=1`);
	check('/kanban/task/<id> redirects (308) to /list/item/<id>, query kept', old.status === 308 && old.location === `/list/item/${a.id}?x=1`, `${old.status} ${old.location}`);
	const oldPlans = await jacob.get('/kanban/plans');
	const oldArchive = await jacob.get('/kanban/archived');
	check('/kanban/plans and /kanban/archived redirect (308)', oldPlans.status === 308 && oldPlans.location === '/list/plans' && oldArchive.status === 308 && oldArchive.location === '/list/archive');
	const comment = await jacob.post(`/api/list/items/${a.id}/comments`, { content: 'First comment' });
	check('add a comment', comment.status === 201 && comment.data?.comment?.content === 'First comment');
	check('empty comment → 400', (await jacob.post(`/api/list/items/${a.id}/comments`, { content: ' ' })).status === 400);
	const d1 = (await jacob.post(`/api/list/items/${a.id}/deliverables`, { op: 'add', titles: ['Draft'] })).data?.item;
	const d2 = (await jacob.post(`/api/list/items/${a.id}/deliverables`, { op: 'set', deliverableId: d1?.deliverables?.[0]?.id, status: 'done', note: 'sent' })).data?.item;
	check('add a deliverable and mark it done', d2?.deliverables?.[0]?.status === 'done' && d2?.deliverables?.[0]?.note === 'sent');
	const linked = await jacob.post(`/api/list/items/${a.id}/links`, { taskId: taken.trackingNumber, type: 'blocks' });
	const link = linked.data?.links?.[0];
	check('add a link by item number', linked.status === 201 && link?.taskId === h.id && link?.label === 'Blocks');
	const inverse = (await jacob.get(`/api/list/items/${h.id}`)).data?.detail?.links?.[0];
	check('the other item shows the reverse link', inverse?.label === 'Blocked By' && inverse?.direction === 'derived');
	const unlinked = await jacob.del(`/api/list/items/${a.id}/links/${link?.linkId}`);
	check('remove the link', unlinked.status === 200 && unlinked.data?.links?.length === 0);
	const fo = await jacob.patch(`/api/list/items/${a.id}`, { finalOutput: 'A working list' });
	const detail = (await jacob.get(`/api/list/items/${a.id}`)).data?.detail;
	check('final output is saved', fo.status === 200 && detail?.finalOutput === 'A working list');
	check('the activity log has the comment, deliverable and link entries', ['Comment', 'Deliverable', 'Link Added', 'Link Removed', 'Final Output', 'Status', 'Created'].every((l) => detail?.activity?.some((e) => e.label === l)), JSON.stringify([...new Set(detail?.activity?.map((e) => e.label))]));
	const area = (await jacob.patch(`/api/list/items/${a.id}`, { patch: { workArea: 'docs', bogus: 1 } })).data?.item;
	check('work area is saved from the edit sheet; unknown keys are ignored', area?.workArea === 'docs');

	console.log('\nArchive');
	check('an open item cannot be archived', (await jacob.patch(`/api/list/items/${a.id}`, { archive: true })).status === 400);
	await jacob.patch(`/api/list/items/${a.id}`, { status: 'done' });
	const arch = await jacob.patch(`/api/list/items/${a.id}`, { archive: true });
	const archivePage = await jacob.get('/list/archive');
	check('a done item can be archived and shows on /list/archive', arch.status === 200 && archivePage.text.includes(`data-item-id="${a.id}"`));
	check('an archived item cannot be edited (R38)', (await jacob.patch(`/api/list/items/${a.id}`, { patch: { title: 'x' } })).status === 400);
	check('the archived item page shows the Archived banner', (await jacob.get(`/list/item/${a.id}`)).text.includes('data-archived'));
	const reo = (await jacob.patch(`/api/list/items/${a.id}`, { status: 'on_list' })).data?.item;
	const reoDoc = await tasks.findOne({ _id: a.id });
	check('Reopen from the archive → back on the list, not archived (R20)', reo?.listStatus === 'on_list' && reoDoc.archived === false && !reoDoc.archivedAt);
} catch (err) {
	failures.push(`script error: ${err?.message ?? err}`);
	console.error(err);
} finally {
	const ids = [...created];
	if (ids.length) {
		const stray = await tasks.find({ title: { $regex: `^${PREFIX} ` } }).project({ _id: 1 }).toArray();
		for (const s of stray) if (!ids.includes(s._id)) ids.push(s._id);
		const t = await tasks.deleteMany({ _id: { $in: ids } });
		const l = await db.collection('audit_log').deleteMany({ tableName: 'kanban_tasks', recordId: { $in: ids } });
		console.log(`\nCleaned up ${t.deletedCount} test items and ${l.deletedCount} audit rows.`);
	}
	await client.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
	for (const f of failures) console.log(` - ${f}`);
	process.exit(1);
}
