/**
 * /list/voice — hub PRD 06 §8: the voice note inbox, the weekly metrics table
 * and the end-of-day check-in grid. Writes (re-file, re-run, confirm, simulate)
 * go through /api/list-voice/**.
 */
import { redirect } from '@sveltejs/kit';
import { connectDB, User, VoiceMemo } from '$lib/server/db';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { getKanbanPolicy } from '$lib/server/kanban/policy';
import { loadInbox } from '$lib/server/voice-memos/inbox';
import { loadWeekMetrics, weekOf } from '$lib/server/voice-memos/metrics';
import { requeueStuck } from '$lib/server/voice-memos/effects';
import { isLocalDatabase } from '$lib/server/voice-memos/pipeline';
import { SERVICE_USERNAME } from '$lib/server/voice-memos/ingest';
import { initialsOf } from '$lib/server/voice-memos/speakers';
import { addDays, labDay, mondayOf, tally, weekdays } from '$lib/server/voice-memos/checkin';
import type { PageServerLoad } from './$types';

const TABS = ['inbox', 'metrics', 'checkin'] as const;

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	await connectDB();

	// R18: effects that never finished get another go. Not awaited — the page does not wait on an LLM.
	void requeueStuck().catch((e) => console.error('[voice] requeue failed', (e as Error)?.message));

	const tabParam = url.searchParams.get('tab') ?? '';
	const tab = (TABS as readonly string[]).includes(tabParam) ? tabParam : 'inbox';
	const today = labDay(new Date());
	const monday = weekOf(url.searchParams.get('week'));
	const days = weekdays(monday);

	const [inbox, metrics, users, eods, policy]: [Awaited<ReturnType<typeof loadInbox>>, Awaited<ReturnType<typeof loadWeekMetrics>>, any[], any[], any] =
		await Promise.all([
			// Metrics: the notes behind a row are that week's notes (R44), not the newest 80.
			tab === 'metrics' ? loadInbox({ week: monday, limit: 200 }) : loadInbox({ limit: 80 }),
			loadWeekMetrics(monday),
			User.find({ isActive: { $ne: false } }).select('_id username firstName lastName').sort({ firstName: 1, username: 1 }).lean(),
			VoiceMemo.find({
				kind: 'eod',
				sourceDeletedAt: null,
				needsPerson: { $ne: true },
				recordedAt: { $gte: new Date(`${addDays(monday, -1)}T00:00:00Z`), $lte: new Date(`${addDays(monday, 6)}T00:00:00Z`) }
			})
				.select('speaker recordedAt')
				.lean(),
			getKanbanPolicy().catch(() => null)
		]);

	const people = users
		.filter((u) => u.username !== SERVICE_USERNAME)
		.map((u) => ({
			id: String(u._id),
			username: String(u.username),
			name: [u.firstName, u.lastName].filter(Boolean).join(' ') || String(u.username),
			initials: initialsOf(u) ?? ''
		}));
	const nameOf = new Map(people.map((p) => [p.username, p]));

	// R45: roster plus anyone with an EOD that week, never the service user.
	const counts = tally(eods, days);
	const roster: string[] = (policy?.eodRoster ?? []).filter((u: string) => u !== SERVICE_USERNAME);
	const checkin = [...new Set([...roster, ...counts.keys()])]
		.filter((u) => u !== SERVICE_USERNAME)
		.map((username) => {
			const cells = days.map((d) => counts.get(username)?.get(d) ?? 0);
			return { username, name: nameOf.get(username)?.name ?? username, cells, sent: cells.filter((n) => n > 0).length };
		})
		.sort((a, b) => a.name.localeCompare(b.name));

	return JSON.parse(
		JSON.stringify({
			tab,
			memos: inbox.memos,
			items: inbox.items,
			metrics,
			checkin,
			days,
			today,
			monday,
			prevWeek: addDays(monday, -7),
			nextWeek: addDays(monday, 7),
			isThisWeek: monday === mondayOf(today),
			people,
			canWrite: hasPermission(locals.user, 'kanban:write'),
			isAdmin: isAdmin(locals.user),
			userId: String(locals.user._id),
			canSimulate: isLocalDatabase() && isAdmin(locals.user)
		})
	);
};
