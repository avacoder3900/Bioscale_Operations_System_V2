import { describe, expect, it } from 'vitest';
import { classifyNote, cutTitle, firstSentence, initialsCandidates, reviewersOnly, spikeItemTitle, kindGrammar } from './grammar';
import { DEFAULT_ALLOWLIST, countWords, durationOf, parseVoicenotesPayload } from './parse';
import { resolveInitials, parseInitialsMap } from './speakers';

const users = [
	{ _id: 'u1', username: 'jacob', firstName: 'Jacob', lastName: 'Quick' },
	{ _id: 'u2', username: 'alejandro', firstName: 'Alejandro', lastName: 'Valdez' },
	{ _id: 'u3', username: 'nick', firstName: 'Nicholas', lastName: 'Cox' }
];
const resolver = (list = users, overrides = new Map<string, string>()) => (c: string[]) => {
	const hit = c.length ? resolveInitials(c, list, overrides) : null;
	return hit ? { user: { _id: hit.user._id, username: hit.user.username }, initials: hit.initials } : null;
};
const resolve = resolver();
const cls = (title: string | null, transcript: string | null = 'some words', tags: string[] = []) =>
	classifyNote({ title, transcript, tags }, DEFAULT_ALLOWLIST, resolve);

/** Hub PRD 06 §6.2 example table. owner: a username, 'holding', or null (= the speaker / not applicable). */
const TABLE: [n: number, title: string, kind: string, speaker: string | null, owner: string | null, extra?: { transcript?: string; tags?: string[] }][] = [
	[1, 'JQ spike order 200 µL tips', 'spike', 'jacob', null],
	[2, 'Spike JQ: order 200 µL tips', 'spike', 'jacob', null],
	[3, 'spike - av - fix label printer', 'spike', 'alejandro', null],
	[4, 'JQ spike for AV recalibrate deck 3', 'spike', 'jacob', 'alejandro'],
	[5, 'JQ spike holding: decide on freezer', 'spike', 'jacob', 'holding'],
	[6, 'Spike for NC check wax temps', 'spike', null, 'nick'],
	[7, 'Spike in temperature readings', 'unsorted', null, null],
	[8, 'Spike on the bench', 'unsorted', null, null],
	[9, 'JQ meeting ops weekly', 'meeting', 'jacob', null],
	[10, 'Mtg AV supplier call', 'meeting', 'alejandro', null],
	[11, 'Meeting notes about magnets', 'unsorted', null, null],
	[12, 'JQ EOD', 'eod', 'jacob', null],
	[13, 'End of day - AV', 'eod', 'alejandro', null],
	[14, 'EOD for NC', 'eod', 'nick', null],
	[15, 'EOD on magnets', 'eod', null, null],
	[16, 'end-of-day jq wrap up', 'eod', 'jacob', null],
	[17, 'Experiment 358 bead wash', 'experiment', null, null],
	[18, 'Groceries', 'unsorted', null, null],
	[19, 'Quick thought', 'spike', 'jacob', null, { transcript: 'Spike, JQ, order more tips. We are nearly out.' }],
	[20, 'JQ AV spike', 'unsorted', null, null],
	[21, 'Periodic check', 'unsorted', null, null],
	[22, 'Untitled', 'spike', null, null, { tags: ['spike'] }]
];

describe('classifyNote — PRD 06 example table', () => {
	it.each(TABLE)('#%i %s → %s', (_n, title, kind, speaker, owner, extra) => {
		const c = cls(title, extra?.transcript, extra?.tags);
		expect(c.kind).toBe(kind);
		expect(c.speaker?.username ?? null).toBe(speaker);
		expect(c.ownerHintHolding ? 'holding' : (c.ownerHint?.username ?? null)).toBe(owner);
	});

	it('says how each one matched', () => {
		expect(cls('JQ spike order tips').matchedBy).toBe('title');
		expect(cls('Untitled', 'x', ['spike']).matchedBy).toBe('tag');
		expect(cls('Quick thought', 'Spike, JQ, order more tips.').matchedBy).toBe('spoken');
		expect(cls('Groceries').matchedBy).toBe('none');
		expect(cls('Experiment 358 bead wash').experimentRef).toBe('358');
	});

	it('leaves the item title once the grammar words are gone', () => {
		expect(cls('JQ spike order 200 µL tips').restTitle).toBe('order 200 µL tips');
		expect(cls('Spike JQ: order 200 µL tips').restTitle).toBe('order 200 µL tips');
		expect(cls('spike - av - fix label printer').restTitle).toBe('fix label printer');
		expect(cls('JQ spike for AV recalibrate deck 3').restTitle).toBe('recalibrate deck 3');
		expect(cls('JQ spike holding: decide on freezer').restTitle).toBe('decide on freezer');
		expect(cls('Spike for NC check wax temps').restTitle).toBe('check wax temps');
		expect(cls('Quick thought', 'Spike, JQ, order more tips. We are nearly out.').restTitle).toBe('order more tips');
		expect(cls('JQ spike').restTitle).toBeNull();
	});

	it('"for XX" beats "holding" when both are there', () => {
		const c = cls('JQ spike for AV general cleanup');
		expect(c.ownerHint?.username).toBe('alejandro');
	});

	it('reads "for <initials>" from the first sentence of the transcript', () => {
		expect(cls('JQ spike recalibrate deck 3', 'This one is for NC. Deck three drifts.').ownerHint?.username).toBe('nick');
		expect(cls('JQ spike recalibrate deck 3', 'Deck three drifts. Maybe for NC.').ownerHint).toBeNull();
	});

	it('accepts spoken-out initials', () => {
		expect(cls('New note', 'Spike, J Q, order more tips.').speaker?.username).toBe('jacob');
		expect(cls('New note', 'Spike J.Q. order more tips.').speaker?.username).toBe('jacob');
	});

	it('tags decide first: a meeting tag, and the old eod / exp tags', () => {
		expect(cls('AV weekly', 'x', ['mtg']).kind).toBe('meeting');
		expect(cls('JQ spike order tips', 'x', ['eod']).kind).toBe('eod');
		expect(cls('Run', 'x', ['exp-ABC123'])).toMatchObject({ kind: 'experiment', experimentRef: 'ABC123' });
		expect(cls('JQ spike order tips', 'x', ['spike'])).toMatchObject({ kind: 'spike', matchedBy: 'tag', restTitle: 'order tips' });
	});

	it('two people with the same initials match nobody until an override names one', () => {
		const twins = [...users, { _id: 'u9', username: 'jq2', firstName: 'Jane', lastName: 'Quill' }];
		const c = classifyNote({ title: 'JQ spike order tips', transcript: 'x', tags: [] }, DEFAULT_ALLOWLIST, resolver(twins));
		expect(c.kind).toBe('unsorted');
		const named = classifyNote(
			{ title: 'JQ spike order tips', transcript: 'x', tags: [] },
			DEFAULT_ALLOWLIST,
			resolver(twins, parseInitialsMap('JQ:jq2'))
		);
		expect(named).toMatchObject({ kind: 'spike', speaker: { username: 'jq2' } });
	});

	it('transcript grammar only looks at the first 120 characters and always needs a person', () => {
		expect(cls('Note', `${'word '.repeat(30)}Spike, JQ, order tips`).kind).toBe('unsorted');
		expect(cls('Note', 'Spike for NC check the wax.').kind).toBe('unsorted');
		expect(cls('Note', 'Meeting, AV, supplier call about lead times.')).toMatchObject({ kind: 'meeting', speaker: { username: 'alejandro' } });
	});

	it('kindGrammar ignores a kind word past the second token', () => {
		expect(kindGrammar('there was a spike today', resolve)).toBeNull();
	});
});

describe('item titles', () => {
	it('cuts at a word boundary with an ellipsis', () => {
		const long = 'order two hundred microliter filter tips and also the thousand microliter ones before the next cartridge run';
		const cut = cutTitle(long);
		expect(cut.length).toBeLessThanOrEqual(80);
		expect(cut.endsWith('…')).toBe(true);
		expect(long.startsWith(cut.slice(0, -1))).toBe(true);
		expect(cutTitle('short one')).toBe('short one');
	});

	it('falls back to the first sentence, then to a generic name', () => {
		const base = { speakerName: 'jacob', day: '2026-12-29' };
		expect(spikeItemTitle({ ...base, restTitle: 'order tips', transcript: 'x' })).toBe('order tips');
		expect(spikeItemTitle({ ...base, restTitle: null, transcript: 'We are out of tips. Order by Friday.' })).toBe('We are out of tips');
		expect(spikeItemTitle({ ...base, restTitle: null, transcript: '' })).toBe('Spike from jacob 2026-12-29');
		expect(spikeItemTitle({ ...base, restTitle: null, matchedBy: 'refiled', title: 'Spike in temperature readings', transcript: 'x' })).toBe(
			'Spike in temperature readings'
		);
	});

	it('with no model the short line is the first sentence capped at nine words (PRD 14 A3)', () => {
		const base = { speakerName: 'jacob', day: '2026-12-29', restTitle: null };
		expect(spikeItemTitle({ ...base, transcript: 'Cut the aluminum shim on the cricut and try one layer on three devices. Then report back.' })).toBe(
			'Cut the aluminum shim on the cricut and try'
		);
		expect(spikeItemTitle({ ...base, restTitle: 'weld the carts and the machine frame before the next build day starts' }).split(' ')).toHaveLength(9);
	});

	it('firstSentence', () => {
		expect(firstSentence('One. Two.')).toBe('One.');
		expect(firstSentence('No stop here')).toBe('No stop here');
		expect(firstSentence('Use 2.5 mL. Then wait.')).toBe('Use 2.5 mL.');
		expect(firstSentence(null)).toBe('');
	});
});

describe('words and duration', () => {
	it('counts words', () => {
		expect(countWords('We are almost out of the 200 microliter tips.')).toBe(9);
		expect(countWords('  ')).toBe(0);
		expect(countWords(null)).toBe(0);
	});

	it('reads a duration from the likely places; large values are milliseconds', () => {
		expect(durationOf(undefined, 90)).toBe(90);
		expect(durationOf('12.5')).toBe(12.5);
		expect(durationOf(90_000)).toBe(90);
		expect(durationOf(undefined, null, 'x')).toBeNull();
		expect(parseVoicenotesPayload({ data: { id: 'n', duration: 61 } }).durationSec).toBe(61);
		expect(parseVoicenotesPayload({ data: { id: 'n', audio: { duration: 30 } } }).durationSec).toBe(30);
		expect(parseVoicenotesPayload({ data: { id: 'n' } }).durationSec).toBeNull();
	});
});

describe('initialsCandidates (R3: where initials may stand)', () => {
	it('next to the kind word, next to EOD, after "for", and in a spoken lead-in', () => {
		expect(initialsCandidates({ title: 'JQ spike order tips' })).toEqual(['JQ']);
		expect(initialsCandidates({ title: 'Spike - jq: order tips' })).toEqual(['JQ']);
		expect(initialsCandidates({ title: 'EOD JQ' })).toContain('JQ');
		expect(initialsCandidates({ title: 'AV spike for JQ recalibrate' })).toEqual(['AV', 'JQ']);
		expect(initialsCandidates({ title: 'Quick thought', transcript: 'Spike, J Q, order more tips.' })).toEqual(['JQ']);
	});

	it('ordinary titles offer nothing', () => {
		expect(initialsCandidates({ title: 'Groceries' })).toEqual([]);
		expect(initialsCandidates({ title: 'Meeting notes about magnets' })).toEqual([]);
		expect(initialsCandidates({ title: null, transcript: null })).toEqual([]);
	});

	it('two people who share initials: neither matches, so the note is unsorted', () => {
		const two = [...users, { _id: 'u9', username: 'jquinn', firstName: 'Jamie', lastName: 'Quinn' }];
		const c = classifyNote({ title: 'JQ spike order tips', transcript: 'x', tags: [] }, DEFAULT_ALLOWLIST, resolver(two));
		expect(c).toMatchObject({ kind: 'unsorted', speaker: null });
		const named = classifyNote({ title: 'JQ spike order tips', transcript: 'x', tags: [] }, DEFAULT_ALLOWLIST, resolver(two, parseInitialsMap('JQ:jacob')));
		expect(named).toMatchObject({ kind: 'spike', speaker: { username: 'jacob' } });
	});
});

describe('review (hub PRD 30 R4, D5)', () => {
	it.each([
		['JQ review', 'jacob'],
		['JQ Review Wednesday morning', 'jacob'],
		['Review JQ', 'jacob'],
		['review - av - thoughts on the draft', 'alejandro'],
		['J.Q. review', 'jacob']
	])('%s → a review by %s', (title, speaker) => {
		const c = cls(title);
		expect(c).toMatchObject({ kind: 'review', matchedBy: 'title', ownerHint: null, ownerHintHolding: false, restTitle: null, experimentRef: null });
		expect(c.speaker?.username).toBe(speaker);
	});

	it('needs the speaker\u2019s own initials next to the word; "for XX" and tags do not make one', () => {
		expect(cls('Review of the wax data').kind).toBe('unsorted');
		expect(cls('Review for AV').kind).toBe('unsorted');
		expect(cls('ZZ review').kind).toBe('unsorted');
		expect(cls('Design review notes').kind).toBe('unsorted');
		expect(cls('Untitled', 'x', ['review']).kind).toBe('unsorted');
		// A review names nobody else and sends nothing to holding.
		expect(cls('JQ review for AV holding')).toMatchObject({ kind: 'review', ownerHint: null, ownerHintHolding: false });
	});

	it('the other kinds still win where they did', () => {
		expect(cls('JQ spike review the wax data')).toMatchObject({ kind: 'spike', restTitle: 'review the wax data' });
		expect(cls('JQ EOD review')).toMatchObject({ kind: 'eod' });
		expect(cls('Untitled', 'x', ['spike'])).toMatchObject({ kind: 'spike' });
	});

	it('is read from the first words of the transcript when the title says nothing', () => {
		const c = cls('New recording', 'JQ review. Give one twenty three to Rachel.');
		expect(c).toMatchObject({ kind: 'review', matchedBy: 'spoken' });
		expect(c.speaker?.username).toBe('jacob');
	});

	it('only a reviewer reviews: from anyone else it is unsorted, with the speaker kept', () => {
		const c = cls('AV review');
		expect(reviewersOnly(c, true)).toBe(c);
		expect(reviewersOnly(c, false)).toMatchObject({ kind: 'unsorted', matchedBy: 'none', speaker: { username: 'alejandro' } });
		const spike = cls('AV spike fix printer');
		expect(reviewersOnly(spike, false)).toBe(spike);
	});
});
