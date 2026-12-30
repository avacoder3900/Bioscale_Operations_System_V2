/**
 * Pairing hints and the daily holding-triage item (hub PRD 13 §6.5–6.6).
 * Nothing here blocks anything: the hint is a nudge and triage is an ordinary
 * list item the system keeps in step with the holding list.
 */
import { connectDB, KanbanTask } from '$lib/server/db';
import { dateKey, weekday } from '$lib/server/cleaning/recurrence';
import { SYSTEM_ACTOR, computePairing, type ListItem, type Pairing } from './logic.js';
import { countHolding, createListItem, listManagers, loadPersonList, setItemStatus, updateItem } from './service.js';

export { computePairing, suggestWorkMode } from './logic.js';
export type { Pairing, PairingHint } from './logic.js';

/** Agent / hands-on counts in Doing and the one-line hint for a person (R33). */
export async function pairingState(userId: string): Promise<Pairing> {
	return computePairing(await loadPersonList(userId));
}

const TRIAGE_SOURCE = 'system:triage';
const OPEN_LEGACY = ['captured', 'processed', 'icebox', 'ready', 'wip', 'waiting', 'blocked', 'review'];
export const triageTitle = (n: number) => `Clear the holding list (${n} ${n === 1 ? 'item' : 'items'})`;

async function openTriageItems(managerId?: string): Promise<any[]> {
	const filter: Record<string, unknown> = { source: TRIAGE_SOURCE, archived: { $ne: true }, status: { $in: OPEN_LEGACY } };
	if (managerId) filter['assignee._id'] = managerId;
	return (await KanbanTask.find(filter).select('_id title assignee').sort({ createdAt: 1 }).lean()) as any[];
}

/**
 * One "Clear the holding list (N items)" item for a manager (R27). Created only
 * when holding is not empty and the manager has no open triage item; an open
 * one from an earlier day is reused with its count refreshed (R28).
 */
export async function ensureTriageItem(managerId: string, day: string = dateKey(new Date())): Promise<ListItem | null> {
	await connectDB();
	const count = await countHolding();
	if (count < 1) return null;
	const title = triageTitle(count);
	const [existing] = await openTriageItems(String(managerId));
	if (existing) return updateItem(String(existing._id), { title }, SYSTEM_ACTOR);
	return createListItem(
		{
			title,
			description: 'Give each holding item to the person who should do it, or drop it.\nHolding: /list/holding',
			assigneeId: String(managerId),
			tags: ['triage'],
			workMode: 'hands_on',
			source: TRIAGE_SOURCE,
			sourceRef: `triage:${managerId}:${day}`
		},
		SYSTEM_ACTOR
	);
}

/** R27 for every manager, on lab working days only (D14). Called by the routine generator. */
export async function ensureTriageItems(day: string = dateKey(new Date())): Promise<{ managers: number; ensured: number }> {
	const dow = weekday(day);
	if (dow < 1 || dow > 5) return { managers: 0, ensured: 0 };
	const managers = await listManagers();
	let ensured = 0;
	for (const m of managers) {
		try {
			if (await ensureTriageItem(m._id, day)) ensured++;
		} catch (err) {
			console.error('[list] triage item failed', err);
		}
	}
	return { managers: managers.length, ensured };
}

/**
 * R29: once holding is empty, open triage items are done. Called lazily when a
 * list page loads holding. Returns the owners whose item was closed.
 */
export async function closeTriageIfClear(): Promise<{ closed: number; ownerIds: string[] }> {
	await connectDB();
	if ((await countHolding()) > 0) return { closed: 0, ownerIds: [] };
	const open = await openTriageItems();
	const ownerIds: string[] = [];
	for (const t of open) {
		try {
			await setItemStatus(String(t._id), 'done', SYSTEM_ACTOR, { reason: 'Holding is clear.' });
			if (t.assignee?._id) ownerIds.push(String(t.assignee._id));
		} catch (err) {
			console.error('[list] closing a triage item failed', err);
		}
	}
	return { closed: ownerIds.length, ownerIds };
}
