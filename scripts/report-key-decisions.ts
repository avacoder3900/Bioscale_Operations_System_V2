/**
 * report-key-decisions.ts — one-off, READ-ONLY report (PRD 01 §10 step 6).
 *
 * Lists decisions that a key caller could have made before the 2026-12-29 lockdown:
 *   1. approval_requests with approvedBy: 'agent'
 *   2. kanban task proposals with decision != 'pending' whose decidedBy is not an
 *      active BIMS username
 *
 * Nothing is changed. Hand the output to Jacob.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/report-key-decisions.ts
 *
 * Reads MONGODB_URI from the environment (or .env through dotenv, as the other scripts do).
 * Prints ids, titles, names and dates only.
 */
import 'dotenv/config';
import mongoose from 'mongoose';

async function main() {
	const uri = process.env.MONGODB_URI;
	if (!uri) {
		console.error('MONGODB_URI is not set');
		process.exit(2);
	}
	await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
	const db = mongoose.connection.db!;
	const host = (() => {
		try {
			return new URL(uri.replace(/^mongodb(\+srv)?:/, 'http:')).host;
		} catch {
			return '<unknown host>';
		}
	})();
	console.log(`# Decisions that may have been made by a key (read-only report)\n# database: ${db.databaseName} on ${host}\n`);

	const approvals = await db
		.collection('approval_requests')
		.find({ approvedBy: 'agent' })
		.project({ changeTitle: 1, status: 1, approvedAt: 1, approvedBy: 1, requesterId: 1 })
		.sort({ approvedAt: -1 })
		.toArray();
	console.log(`## approval_requests with approvedBy: 'agent' — ${approvals.length}`);
	for (const a of approvals) {
		console.log(`- ${a._id}  ${a.status}  approvedAt=${a.approvedAt ? new Date(a.approvedAt).toISOString() : '-'}  requester=${a.requesterId ?? '-'}  "${a.changeTitle ?? ''}"`);
	}

	const users = await db.collection('users').find({ isActive: true }).project({ username: 1 }).toArray();
	const active = new Set(users.map((u) => String(u.username).toLowerCase()));
	const tasks = await db
		.collection('kanban_tasks')
		.find({ 'proposals.decision': { $in: ['approved', 'edited', 'vetoed'] } })
		.project({ title: 1, trackingNumber: 1, proposals: 1 })
		.toArray();
	const rows: string[] = [];
	for (const t of tasks) {
		for (const p of t.proposals ?? []) {
			if (!p.decision || p.decision === 'pending') continue;
			const by = p.decidedBy ? String(p.decidedBy) : '';
			if (by && active.has(by.toLowerCase())) continue;
			rows.push(`- task ${t.trackingNumber ?? t._id}  proposal ${p._id}  ${p.decision}  decidedBy=${by || '(none)'}  decidedAt=${p.decidedAt ? new Date(p.decidedAt).toISOString() : '-'}  "${t.title ?? ''}"`);
		}
	}
	console.log(`\n## proposals decided by someone who is not an active BIMS user — ${rows.length}`);
	for (const r of rows) console.log(r);

	await mongoose.disconnect();
}

main().catch(async (e) => {
	console.error(e instanceof Error ? e.message : e);
	await mongoose.disconnect().catch(() => {});
	process.exit(1);
});
