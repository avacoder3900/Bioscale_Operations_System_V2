/**
 * Hub PRD 06 §10 step 1: what scripts/backfill-voice-word-counts.ts sets on a
 * memo stored before the hub. Pure, so it is unit-tested; the script only
 * reads, calls this, and writes.
 */
import { countWords } from './parse';

const KINDS = ['eod', 'experiment', 'spike', 'meeting', 'unsorted'];

/** The `$set` for one old memo, or null when it is already complete. Existing values are never replaced. */
export function backfillPatch(m: {
	kind?: string | null;
	matchedBy?: string | null;
	transcript?: string | null;
	wordCount?: number | null;
	effects?: { status?: string | null; kind?: string | null } | null;
	createdTaskIds?: string[] | null;
	tasksCreated?: number | null;
	needsPerson?: boolean | null;
	staleAfterEffects?: boolean | null;
}): Record<string, unknown> | null {
	const set: Record<string, unknown> = {};
	const kind = m.kind && KINDS.includes(m.kind) ? m.kind : 'unsorted';
	if (kind !== m.kind) {
		set.kind = kind;
		set.matchedBy = 'none';
	}
	if (typeof m.wordCount !== 'number') set.wordCount = countWords(m.transcript ?? '');
	// Old notes never ran an effect and must not start one now.
	if (!m.effects?.status) {
		set['effects.status'] = 'skipped';
		set['effects.kind'] = kind;
		set['effects.attempts'] = 0;
	}
	if (!Array.isArray(m.createdTaskIds)) set.createdTaskIds = [];
	if (typeof m.tasksCreated !== 'number') set.tasksCreated = Array.isArray(m.createdTaskIds) ? m.createdTaskIds.length : 0;
	if (typeof m.needsPerson !== 'boolean') set.needsPerson = false;
	if (typeof m.staleAfterEffects !== 'boolean') set.staleAfterEffects = false;
	return Object.keys(set).length ? set : null;
}
