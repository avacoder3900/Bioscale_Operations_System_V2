/**
 * Loose work for the list pages (hub PRD 24 §5): holding tasks with no goal, by
 * distance. The Later flag and the goal of a task are worked out on read, so
 * the whole of holding is read (in the service's pages) and sorted here.
 */
import { loadHoldingPage, type ListItem } from '$lib/server/list/service';

export type LooseTab = 'next' | 'later' | 'flagged';
export const LOOSE_TABS: readonly LooseTab[] = ['next', 'later', 'flagged'];
const MAX_PAGES = 20;

/** Every holding item, newest first (up to MAX_PAGES pages of the service's page size). */
export async function loadAllHolding(): Promise<ListItem[]> {
	const out: ListItem[] = [];
	let before: string | null = null;
	for (let i = 0; i < MAX_PAGES; i++) {
		const page = await loadHoldingPage({ before });
		out.push(...page.items);
		if (!page.nextBefore) break;
		before = page.nextBefore;
	}
	return out;
}

export function splitHolding(items: readonly ListItem[]): { queued: ListItem[]; next: ListItem[]; later: ListItem[]; flagged: ListItem[] } {
	const queued = items.filter((i) => !!i.goal || !!i.goalId);
	const loose = items.filter((i) => !i.goal && !i.goalId);
	const next = loose.filter((i) => i.horizon === 'next');
	const later = loose.filter((i) => i.horizon !== 'next');
	return { queued, next, later, flagged: later.filter((i) => i.flagged) };
}
