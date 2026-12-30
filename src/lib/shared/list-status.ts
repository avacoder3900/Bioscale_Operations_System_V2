/**
 * Daily list statuses (hub PRD 00-contracts). Client-safe: no server imports.
 *
 * The list reuses kanban_tasks. `listStatus` is the list's own field; the
 * legacy two-tier `status` is written alongside it (LEGACY_STATUS_FOR) so old
 * readers keep working, and documents that have no listStatus yet are read
 * through deriveListStatus.
 */
export const LIST_STATUSES = ['holding', 'on_list', 'doing', 'waiting', 'done', 'dropped'] as const;
export type ListStatus = (typeof LIST_STATUSES)[number];

export const LIST_STATUS_META: Record<ListStatus, { label: string; color: string }> = {
	holding: { label: 'Holding', color: '#94a3b8' },
	on_list: { label: 'On list', color: '#38bdf8' },
	doing: { label: 'Doing', color: '#10b981' },
	waiting: { label: 'Waiting', color: '#f59e0b' },
	done: { label: 'Done', color: '#22c55e' },
	dropped: { label: 'Dropped', color: '#64748b' }
};

/** What "my list" shows. */
export const OPEN_LIST_STATUSES = ['on_list', 'doing', 'waiting'] as const;

export function isListStatus(s: unknown): s is ListStatus {
	return typeof s === 'string' && (LIST_STATUSES as readonly string[]).includes(s);
}

/** Old two-tier status → list status, for documents that have no listStatus yet. */
export function deriveListStatus(t: {
	listStatus?: string;
	status?: string;
	assignee?: { _id?: string } | null;
}): ListStatus {
	if (isListStatus(t.listStatus)) return t.listStatus;
	switch (t.status) {
		case 'done':
			return 'done';
		case 'declined':
			return 'dropped';
		case 'wip':
			return 'doing';
		case 'waiting':
		case 'blocked':
		case 'review':
			return 'waiting';
		default:
			// ready | captured | processed | icebox (and anything unknown)
			return t.assignee?._id ? 'on_list' : 'holding';
	}
}

/** List status → the legacy status written alongside it (until the legacy field is removed). */
export const LEGACY_STATUS_FOR: Record<ListStatus, string> = {
	holding: 'captured',
	on_list: 'ready',
	doing: 'wip',
	waiting: 'waiting',
	done: 'done',
	dropped: 'declined'
};
