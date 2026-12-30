import { hasPermission, requirePermission } from '$lib/server/permissions';
import { todayKey } from '$lib/server/cleaning/recurrence';
import { connectDB, PartDefinition } from '$lib/server/db';
import { ROSTER_EDIT_PERMISSION, loadCandidates, loadFairness, loadRoster, loadRun, loadTodayItems } from '$lib/server/routine/roster';
import { loadPmOptions, loadPmView } from '$lib/server/routine/pm';
import { loadSupplyView } from '$lib/server/routine/supply';
import type { RoutineKind } from '$lib/server/routine/logic';
import type { PageServerLoad } from './$types';

const KINDS: RoutineKind[] = ['cleaning', 'pm', 'supply'];

async function loadParts() {
	await connectDB();
	const parts = (await PartDefinition.find({ isActive: { $ne: false } }).select('partNumber name').sort({ partNumber: 1 }).limit(1000).lean()) as any[];
	return parts.map((p) => ({ _id: String(p._id), label: [p.partNumber, p.name].filter(Boolean).join(' ') }));
}

export const load: PageServerLoad = async ({ locals, url }) => {
	requirePermission(locals.user, 'kanban:read');
	const today = todayKey();
	const asked = url.searchParams.get('kind') as RoutineKind;
	const kind: RoutineKind = KINDS.includes(asked) ? asked : 'cleaning';
	const canEdit = hasPermission(locals.user, ROSTER_EDIT_PERMISSION);
	const base = {
		today,
		kind,
		canEdit,
		canGenerate: hasPermission(locals.user, 'kanban:write'),
		canSeeCleaning: hasPermission(locals.user, 'cleaning:read')
	};
	try {
		const roster = await loadRoster(kind);
		const [fairness, run, groups, candidates, people, pm, pmOptions, supply, parts] = await Promise.all([
			loadFairness(kind, roster),
			loadRun(kind, today),
			loadTodayItems(kind, today),
			canEdit ? loadCandidates(roster) : Promise.resolve([]),
			canEdit && kind === 'pm' ? loadCandidates(null) : Promise.resolve([]),
			kind === 'pm' ? loadPmView(today) : Promise.resolve(null),
			kind === 'pm' && canEdit ? loadPmOptions() : Promise.resolve(null),
			kind === 'supply' ? loadSupplyView() : Promise.resolve(null),
			kind === 'supply' && canEdit ? loadParts() : Promise.resolve([])
		]);
		return { ...base, loadError: false, roster, fairness, run, groups, candidates, people, pm, pmOptions, supply, parts };
	} catch (err) {
		console.error('[routine] could not load the routine page', err);
		return { ...base, loadError: true, roster: null, fairness: [], run: null, groups: [], candidates: [], people: [], pm: null, pmOptions: null, supply: null, parts: [] };
	}
};
