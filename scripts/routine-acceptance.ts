/**
 * Hub PRD 12 — acceptance run for routine work (A1–A9, A11, A12) plus the PM and
 * supply kinds, against a throw-away LOCAL database.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/routine-acceptance.ts
 *
 * It uses its own database (`bims_routine_accept` on 127.0.0.1), drops it at the
 * start and never touches `bims_dev` or anything remote. A10 and A13 are HTTP
 * checks (see the PRD); A14 is `npx vitest run src/lib/server/routine`.
 */
const URI = 'mongodb://127.0.0.1:27017/bims_routine_accept';
process.env.MONGODB_URI = URI;

import mongoose from 'mongoose';

type Check = { id: string; ok: boolean; detail: string };
const checks: Check[] = [];
function check(id: string, ok: boolean, detail = '') {
	checks.push({ id, ok, detail });
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  ${detail}` : ''}`);
}

async function main() {
	const db = await import('../src/lib/server/db/index.js');
	const { connectDB, KanbanTask, CleaningArea, CleaningSchedule, CleaningRecord, RoutineRoster, PmSchedule, PmRecord, Equipment, CalibrationRecord, StandingTarget, AuditLog } = db as any;
	const { generate, generateRoutineItems } = await import('../src/lib/server/routine/generate.js');
	const { closeRoutineItemFor, reopenRoutineItemFor } = await import('../src/lib/server/routine/sync.js');
	const { loadFairness, loadRoster, saveRoster, addAway } = await import('../src/lib/server/routine/roster.js');
	const { completePmItem, saveChecklist } = await import('../src/lib/server/routine/pm.js');
	const { setItemStatus, loadPersonList } = await import('../src/lib/server/list/service.js');
	const { todayKey, addDays, weekday } = await import('../src/lib/server/cleaning/recurrence.js');

	await connectDB();
	const conn = mongoose.connection;
	if (conn.db!.databaseName !== 'bims_routine_accept' || !['127.0.0.1', 'localhost'].includes(conn.host)) {
		throw new Error(`REFUSED: connected to ${conn.host}/${conn.db!.databaseName}`);
	}
	await conn.db!.dropDatabase();
	for (const m of [KanbanTask, CleaningRecord, RoutineRoster, PmRecord]) await m.createIndexes();

	const today = todayKey();
	const yesterday = addDays(today, -1);
	const start = addDays(today, -60);
	const users = [
		{ _id: 'u_jacob', username: 'jacob' },
		{ _id: 'u_alejandro', username: 'alejandro' },
		{ _id: 'u_nicholas', username: 'nicholas' }
	];
	await conn.db!.collection<any>('users').insertMany(users.map((u) => ({ ...u, isActive: true, roles: [] })));
	const [jacob, alejandro, nicholas] = users;
	await CleaningArea.create([
		{ _id: 'a_wax', name: 'Wax Room', sortOrder: 2, isActive: true },
		{ _id: 'a_bench', name: 'Assembly Bench', sortOrder: 1, isActive: true }
	]);
	const daily = { kind: 'daily', interval: 1 };
	await CleaningSchedule.create([
		{ _id: 'S1', areaId: 'a_wax', areaName: 'Wax Room', title: 'Mop floor', frequency: daily, startDate: start, isActive: true },
		{ _id: 'S2', areaId: 'a_bench', areaName: 'Assembly Bench', title: 'Wipe benches', frequency: daily, startDate: start, isActive: true },
		{ _id: 'S3', areaId: 'a_wax', areaName: 'Wax Room', title: 'Empty sharps', frequency: { kind: 'weekly', interval: 1, daysOfWeek: [weekday(yesterday)] }, startDate: start, assignedTo: nicholas, isActive: true }
	]);
	await saveRoster('cleaning', [jacob._id, alejandro._id], jacob);
	const cursor = async (kind = 'cleaning') => ((await RoutineRoster.findOne({ kind, isActive: true }).lean()) as any)?.cursor;
	const itemFor = async (scheduleId: string, date: string) => (await KanbanTask.findOne({ 'routine.scheduleId': scheduleId, 'routine.occurrenceDate': date }).lean()) as any;
	const fresh = async () => {
		await KanbanTask.deleteMany({});
		await CleaningRecord.deleteMany({});
		await RoutineRoster.updateOne({ kind: 'cleaning' }, { $set: { cursor: 0, away: [] } });
	};

	// ---- A1 / A2 (the day is "yesterday" so A7 can roll into today)
	const a1 = await generate('cleaning', yesterday, jacob);
	const [s1, s2, s3] = await Promise.all([itemFor('S1', yesterday), itemFor('S2', yesterday), itemFor('S3', yesterday)]);
	check('A1', a1.created === 3 && s2?.assignee?.username === 'jacob' && s1?.assignee?.username === 'alejandro' && s3?.assignee?.username === 'nicholas' && (await cursor()) === 2 && [s1, s2, s3].every((t) => t.workMode === 'hands_on' && t.tags.includes('cleaning') && t.routine.kind === 'cleaning'),
		`created=${a1.created} S2→${s2?.assignee?.username} S1→${s1?.assignee?.username} S3→${s3?.assignee?.username} cursor=${await cursor()}`);
	const a2 = await generate('cleaning', yesterday, jacob);
	check('A2', a2.created === 0 && a2.skipped === 3 && (await cursor()) === 2, `created=${a2.created} skipped=${a2.skipped} cursor=${await cursor()}`);

	// ---- A3 / A4
	await setItemStatus(String(s2._id), 'done', jacob);
	let rec: any = await CleaningRecord.findOne({ scheduleId: 'S2', dueDate: yesterday }).lean();
	check('A3', rec?.status === 'completed' && rec?.completedBy?.username === 'jacob', `record=${rec?.status} by ${rec?.completedBy?.username}`);
	await setItemStatus(String(s2._id), 'on_list', jacob);
	rec = await CleaningRecord.findOne({ scheduleId: 'S2', dueDate: yesterday }).lean();
	const del: any = await AuditLog.findOne({ tableName: 'cleaning_records', action: 'DELETE' }).lean();
	check('A4', !rec && del?.oldData?.scheduleId === 'S2', `record gone=${!rec} audit DELETE holds old record=${del?.oldData?.scheduleId === 'S2'}`);

	// ---- A5
	await setItemStatus(String(s1._id), 'dropped', alejandro, { reason: 'Room closed' });
	rec = await CleaningRecord.findOne({ scheduleId: 'S1', dueDate: yesterday }).lean();
	check('A5', rec?.status === 'skipped' && rec?.notes === 'Room closed', `record=${rec?.status} notes=${rec?.notes}`);

	// ---- A6 (the two calls the cleaning page's complete / undo actions make)
	await closeRoutineItemFor('S3', yesterday, 'completed', nicholas);
	const closed = (await itemFor('S3', yesterday)).listStatus;
	await reopenRoutineItemFor('S3', yesterday, nicholas);
	const reopened = (await itemFor('S3', yesterday)).listStatus;
	check('A6', closed === 'done' && reopened === 'on_list', `sign-off → ${closed}; undo → ${reopened}`);

	// ---- A7 (S2 is open, dated yesterday, on Jacob's list since yesterday)
	await KanbanTask.updateOne({ _id: s2._id }, { $set: { onListSince: new Date(Date.now() - 86_400_000) } });
	const a7 = await generate('cleaning', today, jacob);
	const openS2 = (await KanbanTask.find({ 'routine.scheduleId': 'S2', listStatus: { $in: ['holding', 'on_list', 'doing', 'waiting'] } }).lean()) as any[];
	rec = await CleaningRecord.findOne({ scheduleId: 'S2', dueDate: yesterday }).lean();
	const jacobList = await loadPersonList(jacob._id);
	const s2Item = jacobList.find((i: any) => i.routine?.scheduleId === 'S2');
	check('A7', a7.redated >= 1 && openS2.length === 1 && openS2[0].routine.occurrenceDate === today && openS2[0].assignee.username === 'jacob' && s2Item?.daysOnList === 1 && rec?.status === 'skipped' && rec?.notes === `Missed — rolled into ${today}` && rec?.completedBy?.username === 'system',
		`redated=${a7.redated} open S2 items=${openS2.length} dated ${openS2[0]?.routine.occurrenceDate} owner=${openS2[0]?.assignee?.username} daysOnList=${s2Item?.daysOnList} missed record="${rec?.notes}" by ${rec?.completedBy?.username}`);

	// ---- A8 (fresh day, Jacob away)
	await fresh();
	await addAway('cleaning', { userId: jacob._id, from: today, to: today }, alejandro);
	const a8 = await generate('cleaning', today, alejandro);
	const a8owners = [(await itemFor('S1', today))?.assignee?.username, (await itemFor('S2', today))?.assignee?.username];
	const fair = await loadFairness('cleaning', await loadRoster('cleaning'));
	check('A8', a8owners.every((o) => o === 'alejandro') && (await cursor()) === 4 && fair.find((f: any) => f.username === 'jacob')?.assigned28 === 0,
		`owners=${a8owners.join(',')} cursor=${await cursor()} jacob assigned=${fair.find((f: any) => f.username === 'jacob')?.assigned28}`);

	// ---- A9 (fresh day, empty roster)
	await fresh();
	await saveRoster('cleaning', [], jacob);
	const a9 = await generate('cleaning', today, jacob);
	const held = await KanbanTask.countDocuments({ 'routine.scheduleId': { $in: ['S1', 'S2'] }, listStatus: 'holding' });
	check('A9', a9.toHolding === 2 && held === 2, `toHolding=${a9.toHolding} in holding=${held}`);

	// ---- A11
	let msg = '';
	await generateRoutineItems(addDays(today, 1), jacob).catch((e: Error) => (msg = e.message));
	check('A11', msg === 'Cannot generate routine work for a future day.', msg);

	// ---- A12 (two runs at the same moment)
	await fresh();
	await saveRoster('cleaning', [jacob._id, alejandro._id], jacob);
	const [r1, r2] = await Promise.all([generate('cleaning', yesterday, jacob), generate('cleaning', yesterday, jacob)]);
	const n12 = await KanbanTask.countDocuments({ 'routine.kind': 'cleaning' });
	check('A12', n12 === 3 && r1.errors.length + r2.errors.length === 0, `items=${n12} created=${r1.created}+${r2.created} errors=${r1.errors.length + r2.errors.length}`);

	// ---- PM
	await Equipment.create([
		{ _id: 'eq_cent', name: 'Centrifuge 1', equipmentType: 'oven', status: 'active', usageLog: Array.from({ length: 12 }, (_, i) => ({ usageType: 'run', runId: `r${i}`, createdAt: new Date() })) },
		{ _id: 'eq_pip', name: 'Pipette P200', equipmentType: 'robot', status: 'active' }
	]);
	await CalibrationRecord.create({ _id: 'cal_old', equipmentId: 'eq_pip', equipmentType: 'robot', calibrationDate: new Date(`${addDays(today, -85)}T12:00:00Z`), nextCalibrationDue: new Date(`${addDays(today, 5)}T12:00:00Z`), status: 'pass' });
	await PmSchedule.create([
		{ _id: 'PM_cal', title: 'Monthly inspection', target: { type: 'equipment', id: 'eq_cent', name: 'Centrifuge 1' }, trigger: { kind: 'calendar', frequency: { kind: 'daily', interval: 30 }, startDate: addDays(today, -30) }, isActive: true },
		{ _id: 'PM_use', title: 'Grease rotor', target: { type: 'equipment', id: 'eq_cent', name: 'Centrifuge 1' }, trigger: { kind: 'usage', counter: 'equipment.usageLog', every: 10, lastCount: 0 }, isActive: true },
		{ _id: 'PM_calib', title: 'Calibrate', target: { type: 'equipment', id: 'eq_pip', name: 'Pipette P200' }, trigger: { kind: 'calibration_due', leadDays: 14, intervalDays: 90 }, assignedTo: nicholas, isActive: true,
			checklist: [{ _id: 'c1', text: 'Gravimetric check', requiresValue: true, unit: 'µL' }, { _id: 'c2', text: 'Label updated' }] },
		{ _id: 'PM_notdue', title: 'Not due', target: { type: 'other', name: 'Bench' }, trigger: { kind: 'usage', counter: 'manual', every: 100, lastCount: 0, currentCount: 5 }, isActive: true }
	]);
	await saveRoster('pm', [alejandro._id, jacob._id], jacob);
	const pm1 = await generate('pm', today, jacob);
	const calib = await itemFor('PM_calib', addDays(today, 5 - 14));
	const use = await itemFor('PM_use', today);
	const calItem = await itemFor('PM_cal', today);
	check('PM1 generate', pm1.created === 3 && calib?.assignee?.username === 'nicholas' && !!use && !!calItem && calib.tags.includes('pm') && (await cursor('pm')) === 2,
		`created=${pm1.created} calibration→${calib?.assignee?.username} dated ${calib?.routine?.occurrenceDate}, usage→${use?.assignee?.username}, calendar→${calItem?.assignee?.username}, pm cursor=${await cursor('pm')}`);
	const pm2 = await generate('pm', today, jacob);
	check('PM2 idempotent', pm2.created === 0 && pm2.skipped === 3 && (await cursor('pm')) === 2, `created=${pm2.created} skipped=${pm2.skipped}`);

	// Done without the checklist is refused: the item goes straight back.
	await setItemStatus(String(calib._id), 'done', nicholas);
	const after = await itemFor('PM_calib', calib.routine.occurrenceDate);
	check('PM3 checklist refusal', after.listStatus === 'on_list' && !(await PmRecord.exists({ scheduleId: 'PM_calib', status: 'completed' })) && after.activityLog.some((a: any) => a.action === 'routine.checklist_required'),
		`status after done without checklist=${after.listStatus}`);
	let refusal = '';
	await completePmItem(String(calib._id), { results: [{ itemId: 'c1', done: true, value: '' }] }, nicholas).catch((e: Error) => (refusal = e.message));
	check('PM4 sign-off route refusal', refusal === 'Fill in the checklist first.', refusal);

	await saveChecklist(String(calib._id), [{ itemId: 'c1', value: '199.4' }], nicholas);
	await completePmItem(String(calib._id), { results: [{ itemId: 'c1', value: '199.4' }, { itemId: 'c2', done: true }], notes: 'Within tolerance' }, nicholas);
	const pmRec: any = await PmRecord.findOne({ scheduleId: 'PM_calib' }).lean();
	const newCal: any = await CalibrationRecord.findOne({ equipmentId: 'eq_pip' }).sort({ calibrationDate: -1 }).lean();
	check('PM5 calibration sign-off', pmRec?.status === 'completed' && pmRec.calibrationRecordId === String(newCal._id) && newCal.performedBy?.username === 'nicholas' && newCal.nextCalibrationDue.toISOString().slice(0, 10) === addDays(today, 90) && pmRec.checklistResults.length === 2,
		`pm_record=${pmRec?.status}; calibration record next due ${newCal?.nextCalibrationDue?.toISOString().slice(0, 10)} by ${newCal?.performedBy?.username}`);
	const pm3 = await generate('pm', today, jacob);
	check('PM6 calibration not due again', pm3.created === 0, `created=${pm3.created} skipped=${pm3.skipped}`);

	await setItemStatus(String(use._id), 'done', jacob);
	let sched: any = await PmSchedule.findById('PM_use').lean();
	let eq: any = await Equipment.findById('eq_cent').lean();
	const maint = eq.usageLog.filter((u: any) => u.usageType === 'maintenance').length;
	check('PM7 usage sign-off', sched.trigger.lastCount === 12 && maint === 1 && !!(await PmRecord.exists({ scheduleId: 'PM_use', status: 'completed' })), `lastCount=${sched.trigger.lastCount} maintenance log entries=${maint}`);
	await setItemStatus(String(use._id), 'on_list', jacob);
	sched = await PmSchedule.findById('PM_use').lean();
	eq = await Equipment.findById('eq_cent').lean();
	check('PM8 reopen undoes it', sched.trigger.lastCount === 0 && !eq.usageLog.some((u: any) => u.usageType === 'maintenance') && !(await PmRecord.exists({ scheduleId: 'PM_use' })),
		`lastCount=${sched.trigger.lastCount} maintenance entries=${eq.usageLog.filter((u: any) => u.usageType === 'maintenance').length}`);
	await setItemStatus(String(calib._id), 'on_list', nicholas);
	const calAfter = await CalibrationRecord.countDocuments({ equipmentId: 'eq_pip' });
	const draft: any = await PmRecord.findOne({ scheduleId: 'PM_calib' }).lean();
	check('PM9 reopen removes the calibration record', calAfter === 1 && draft?.status === 'draft', `calibration records=${calAfter} pm_record=${draft?.status}`);

	// ---- Supply
	await StandingTarget.create([
		{ _id: 'st_gloves', name: 'Nitrile gloves (boxes)', metric: { kind: 'manual', params: { value: 2 } }, target: 10, reorderPoint: 3, batchSize: 10, active: true },
		{ _id: 'st_tips', name: 'P200 tips (racks)', metric: { kind: 'manual', params: { value: 40 } }, target: 50, reorderPoint: 10, batchSize: 20, active: true }
	]);
	const sup1 = await generate('supply', yesterday, jacob);
	const glove = await itemFor('standing:st_gloves', yesterday);
	check('SUP1 generate', sup1.created === 1 && sup1.toHolding === 1 && glove?.listStatus === 'holding' && glove.sourceRef === 'standing:st_gloves' && glove.tags.includes('supply'),
		`created=${sup1.created} toHolding=${sup1.toHolding} (no supply roster) title="${glove?.title}"`);
	const sup2 = await generate('supply', today, jacob);
	check('SUP2 one open item per target', sup2.created === 0 && sup2.redated === 0 && (await KanbanTask.countDocuments({ 'routine.kind': 'supply' })) === 1, `next day: created=${sup2.created} skipped=${sup2.skipped} redated=${sup2.redated}`);
	await setItemStatus(String(glove._id), 'done', jacob);
	const sup3 = await generate('supply', today, jacob);
	check('SUP3 quiet after done', sup3.created === 0, `created=${sup3.created}`);

	// ---- Everything at once
	const all = await generateRoutineItems(today, jacob);
	check('ALL kinds in one run', !!all.byKind.cleaning && !!all.byKind.pm && !!all.byKind.supply && all.errors.length === 0, `created=${all.created} skipped=${all.skipped} redated=${all.redated} errors=${all.errors.length}`);

	await conn.db!.dropDatabase();
	await mongoose.disconnect();
	const failed = checks.filter((c) => !c.ok);
	console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
	process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
	console.error('Acceptance run failed:', err);
	await mongoose.disconnect().catch(() => {});
	process.exit(1);
});
