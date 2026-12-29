/** Pure parts of the item detail page (no database): input rules and activity-log wording. */
import { LIST_STATUS_META, isListStatus } from '$lib/shared/list-status';
import { ListError } from './logic.js';

export const COMMENT_MAX = 4000;
export const DELIVERABLE_MAX = 20;
export const DELIVERABLE_TITLE_MAX = 200;
export const FINAL_OUTPUT_MAX = 2000;
export const DELIVERABLE_STATUSES = ['pending', 'in_progress', 'done'] as const;
export type DeliverableStatus = (typeof DELIVERABLE_STATUSES)[number];

/** Link types an item can store. `follows` (PRD 14 B) is written by "Done, next…": the new item follows the finished one. */
export const LINK_TYPES = ['blocks', 'blocked_by', 'relates_to', 'follows'] as const;
/** A stored type, or `followed_by`: never stored, only the reverse of `follows` as the finished item shows it. */
export type LinkType = (typeof LINK_TYPES)[number] | 'followed_by';
export const LINK_INVERSE: Record<LinkType, LinkType> = {
	blocks: 'blocked_by',
	blocked_by: 'blocks',
	relates_to: 'relates_to',
	follows: 'followed_by',
	followed_by: 'follows'
};
export const LINK_LABEL: Record<LinkType, string> = {
	blocks: 'Blocks',
	blocked_by: 'Blocked By',
	relates_to: 'Relates To',
	follows: 'Follows',
	followed_by: 'Followed By'
};

/** One item of a follow-up chain, as the item page links it. */
export type ChainRef = { id: string; trackingNumber: string | null; title: string };
/** "TASK-301 ← TASK-288": nearest first, each one following the next. Items with no number show their title. */
export function chainText(refs: readonly ChainRef[], arrow: '←' | '→'): string {
	return refs.map((r) => r.trackingNumber ?? r.title).join(` ${arrow} `);
}

/** A comment of 1–4000 characters after trimming, or a ListError. */
export function cleanComment(raw: unknown): string {
	const t = typeof raw === 'string' ? raw.trim() : '';
	if (!t || t.length > COMMENT_MAX) throw new ListError('INVALID_INPUT', `Write a comment of 1–${COMMENT_MAX} characters.`);
	return t;
}

/** Trimmed deliverable titles (blank ones skipped, each cut to 200 characters); a ListError when none is left. */
export function cleanDeliverableTitles(raw: unknown): string[] {
	const list: unknown[] = Array.isArray(raw) ? raw : [raw];
	const out = list
		.map((t) => (typeof t === 'string' ? t.trim().replace(/\s+/g, ' ').slice(0, DELIVERABLE_TITLE_MAX) : ''))
		.filter(Boolean);
	if (!out.length) throw new ListError('INVALID_INPUT', 'Give the deliverable a title.');
	return out;
}

const statusLabel = (s: unknown) => (isListStatus(s) ? LIST_STATUS_META[s].label : String(s ?? '?'));
const FIELD_LABEL: Record<string, string> = {
	title: 'title',
	description: 'description',
	project: 'project',
	tags: 'tags',
	dueDate: 'due date',
	workMode: 'work mode',
	estimateDays: 'estimate',
	workArea: 'work area',
	managerPinned: 'pin',
	reviewerId: 'reviewer'
};

/**
 * One activity-log entry as a short label and a line of plain text. Entries
 * come from the list (`list.*`) and from older board code; anything unknown is
 * shown by its action name so nothing in the log is hidden.
 */
export function describeActivity(action: string, details: unknown): { label: string; text: string } {
	const d = (details && typeof details === 'object' ? details : {}) as Record<string, any>;
	switch (action) {
		case 'list.create':
			return { label: 'Created', text: d.assignee ? `On ${d.assignee}'s list` : 'In holding' };
		case 'list.status': {
			const extra = [d.waitingOn && `waiting on ${d.waitingOn}`, d.reason].filter(Boolean).join(' · ');
			return { label: 'Status', text: `${statusLabel(d.from)} → ${statusLabel(d.to)}${extra ? ` · ${extra}` : ''}` };
		}
		case 'list.assign':
			if (d.kind === 'holding') return { label: 'To Holding', text: d.from ? `From ${d.from}` : '' };
			if (d.kind === 'take') return { label: 'Taken', text: d.from ? `From ${d.from}` : 'From holding' };
			return { label: 'Given', text: `${d.from ?? 'Holding'} → ${d.to ?? '?'}` };
		case 'list.reorder':
			return { label: 'Re-ordered', text: typeof d.position === 'number' ? `Moved to position ${d.position}` : '' };
		case 'list.update': {
			if (d.comment) return { label: 'Comment', text: String(d.comment) };
			if (d.managerNote) return { label: 'Note', text: String(d.managerNote) };
			if (d.deliverablesAdded) return { label: 'Deliverable Added', text: [].concat(d.deliverablesAdded).join(', ') };
			if (d.deliverableRemoved) return { label: 'Deliverable Removed', text: String(d.deliverableRemoved) };
			if (d.deliverable) {
				const parts = [d.status && String(d.status).replace('_', ' '), d.note && `note: ${d.note}`].filter(Boolean).join(' · ');
				return { label: 'Deliverable', text: `${d.deliverable}${parts ? ` · ${parts}` : ''}` };
			}
			if ('finalOutput' in d) return { label: 'Done When', text: d.finalOutput ? String(d.finalOutput) : 'Cleared' };
			if (d.followedBy) return { label: 'Followed By', text: [d.followedBy.trackingNumber, d.followedBy.title].filter(Boolean).join(' ') };
			if (d.linkAdded) return { label: 'Link Added', text: String(d.linkAdded.title ?? d.linkAdded.taskId ?? '') };
			if (d.linkRemoved) return { label: 'Link Removed', text: '' };
			if (d.archived) return { label: 'Archived', text: '' };
			const fields = Object.keys(d)
				.filter((k) => k !== 'via')
				.map((k) => FIELD_LABEL[k] ?? k);
			return { label: 'Edited', text: fields.join(', ') };
		}
		default: {
			const from = d.fromStatus ?? d.from;
			const to = d.toStatus ?? d.to;
			const text = from && to ? `${from} → ${to}` : typeof d.description === 'string' ? d.description : typeof d.title === 'string' ? d.title : '';
			const label = action
				.replace(/^task_/, '')
				.replace(/[._]/g, ' ')
				.replace(/\b\w/g, (c) => c.toUpperCase());
			return { label: label || 'Change', text: String(text).slice(0, 200) };
		}
	}
}
