/**
 * Git and BIMS activity (hub PRD 14 §6 E2–E3): pure unit tests. No database.
 */
import { describe, expect, it } from 'vitest';
import {
	ACTIVITY_TABLES,
	activityLine,
	areaOf,
	commitsOf,
	countByArea,
	dayContextText,
	labDayRange,
	parseCommit,
	receiptLines,
	summarizeGit
} from './activity-logic';

const session = (over: Record<string, unknown> = {}) => ({
	id: 's1',
	status: 'ended',
	taskId: 't1',
	taskTitle: 'Sort the drawings',
	trackingNumber: 'TASK-301',
	branch: 'hub/jacob/TASK-301',
	receipt: { endedReason: 'finished', commits: ['abc1234 feat(list): add the bracket', 'def5678 test(list): cover pins'], filesChanged: 7 },
	...over
});

describe('commits in a receipt', () => {
	it('splits "<hash> <subject>" and keeps a line with no hash as the subject', () => {
		expect(parseCommit('abc1234 feat(list): add the bracket')).toEqual({ hash: 'abc1234', subject: 'feat(list): add the bracket' });
		expect(parseCommit('Fix the thing')).toEqual({ hash: null, subject: 'Fix the thing' });
		expect(parseCommit('abc1234')).toEqual({ hash: 'abc1234', subject: '' });
		expect(parseCommit('  ')).toBeNull();
		expect(parseCommit(42)).toBeNull();
	});
	it('reads none from a session with no receipt', () => {
		expect(commitsOf(session({ receipt: null }))).toEqual([]);
		expect(commitsOf(null)).toEqual([]);
		expect(commitsOf(session())).toHaveLength(2);
	});
});

describe('summarizeGit', () => {
	it('adds up sessions, commits, files changed and branches', () => {
		const out = summarizeGit([
			session(),
			session({ id: 's2', branch: 'hub/jacob/TASK-301-2', receipt: { commits: ['0123abc one'], filesChanged: 5 } }),
			session({ id: 's3', status: 'running', receipt: null })
		]);
		expect(out).toMatchObject({ sessions: 3, withReceipt: 2, commits: 3, filesChanged: 12, branches: ['hub/jacob/TASK-301', 'hub/jacob/TASK-301-2'] });
		expect(out.text).toBe('3 sessions · 3 commits · 12 files changed');
	});
	it('uses the singular, and says nothing when there are no sessions', () => {
		expect(summarizeGit([session({ receipt: { commits: ['abc1234 x'], filesChanged: 1 } })]).text).toBe('1 session · 1 commit · 1 file changed');
		expect(summarizeGit([]).text).toBeNull();
		expect(summarizeGit(null).sessions).toBe(0);
	});
});

describe('receiptLines', () => {
	it('names the item, its task id, the branch and the commit subjects', () => {
		const [line] = receiptLines([session()]);
		expect(line).toBe(
			'Agent session on "TASK-301 Sort the drawings" (taskId t1, branch hub/jacob/TASK-301, ended: finished, 7 files changed). 2 commits: feat(list): add the bracket; test(list): cover pins.'
		);
	});
	it('caps the commits it lists and says how many are left out', () => {
		const commits = Array.from({ length: 11 }, (_, i) => `abc123${i % 10} commit ${i}`);
		const [line] = receiptLines([session({ receipt: { commits, filesChanged: 0 } })]);
		expect(line).toContain('11 commits: commit 0;');
		expect(line).toContain('; and 3 more.');
	});
	it('says so when a session made no commits', () => {
		expect(receiptLines([session({ receipt: { commits: [], filesChanged: 3, endedReason: 'stopped' } })])[0]).toContain('ended: stopped, 3 files changed). no commits.');
	});
});

describe('BIMS activity by area', () => {
	it('maps audit tables to areas and ignores the rest', () => {
		expect(areaOf('work_instructions')).toBe('work_instructions');
		expect(areaOf('inventory_transactions')).toBe('inventory');
		expect(areaOf('receiving_lots')).toBe('rog');
		expect(areaOf('assay_definitions')).toBe('research');
		expect(areaOf('kanban_tasks')).toBe('list');
		expect(areaOf('auth')).toBeNull();
		expect(areaOf('agent_sessions')).toBeNull();
		expect(areaOf(undefined)).toBeNull();
		expect(ACTIVITY_TABLES).not.toContain('auth');
	});
	it('counts changes and distinct records', () => {
		const areas = countByArea([
			{ tableName: 'part_definitions', recordId: 'p1' },
			{ tableName: 'part_definitions', recordId: 'p1' },
			{ tableName: 'inventory_transactions', recordId: 'x1' },
			{ tableName: 'work_instructions', recordId: 'w1' },
			{ tableName: 'work_instructions', recordId: 'w1' },
			{ tableName: 'work_instructions', recordId: 'w2' },
			{ tableName: 'auth', recordId: 'a' }
		]);
		expect(areas.inventory).toEqual({ changes: 3, records: 2 });
		expect(areas.work_instructions).toEqual({ changes: 3, records: 2 });
		expect(areas.rog).toEqual({ changes: 0, records: 0 });
	});
	it('writes the one line, and nothing when there is nothing', () => {
		const rows = [
			...Array.from({ length: 14 }, (_, i) => ({ tableName: 'inventory_transactions', recordId: `i${i}` })),
			{ tableName: 'work_instructions', recordId: 'w1' },
			{ tableName: 'work_instructions', recordId: 'w2' },
			{ tableName: 'work_instructions', recordId: 'w2' }
		];
		expect(activityLine(countByArea(rows))).toBe('Today in BIMS: 14 inventory changes, 2 work instructions edited');
		expect(activityLine(countByArea([{ tableName: 'receiving_lots', recordId: 'r' }]))).toBe('Today in BIMS: 1 ROG change');
		expect(activityLine(countByArea([]))).toBeNull();
		expect(activityLine(countByArea([{ tableName: 'auth', recordId: 'a' }]))).toBeNull();
	});
});

describe('labDayRange', () => {
	it('is local midnight to local midnight in lab time, winter and summer', () => {
		const winter = labDayRange('2026-12-29');
		expect(winter.start.toISOString()).toBe('2026-12-29T06:00:00.000Z');
		expect(winter.end.toISOString()).toBe('2026-12-30T06:00:00.000Z');
		const summer = labDayRange('2026-07-01');
		expect(summer.start.toISOString()).toBe('2026-07-01T05:00:00.000Z');
	});
	it('covers a clock-change day', () => {
		const spring = labDayRange('2026-03-08');
		expect((spring.end.getTime() - spring.start.getTime()) / 3_600_000).toBe(23);
	});
});

describe('dayContextText', () => {
	it('is empty when nothing was recorded', () => {
		expect(dayContextText({ username: 'jacob', day: '2026-12-29', receipts: [], activity: null })).toBe('');
	});
	it('wraps the receipts and the BIMS line, and tells the parser how far to trust them', () => {
		const text = dayContextText({ username: 'jacob', day: '2026-12-29', receipts: [session()], activity: 'In BIMS that day: 2 inventory changes' });
		expect(text).toContain('<recorded_today for="jacob" day="2026-12-29">');
		expect(text).toContain('- Agent session on "TASK-301 Sort the drawings" (taskId t1');
		expect(text).toContain('- In BIMS that day: 2 inventory changes');
		expect(text).toContain('Never create a task, move a task or mark anything done from this block alone.');
	});
});
