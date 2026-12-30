/**
 * Hub PRD 06: the title grammar for the shared Voicenotes account.
 *
 *   <initials> <kind> [rest]   or   <kind> <initials> [rest]
 *
 * Kinds: spike, meeting (mtg), eod (end of day), review (hub PRD 30: a
 * reviewer's spoken morning review; from anyone else it is `unsorted`).
 * `experiment` keeps its old rules. A note that matches nothing is `unsorted`
 * — stored, never dropped.
 *
 * Pure functions — no DB, no env. People are looked up through the `resolve`
 * callback (speakers.ts resolveInitials bound to the active users), so initials
 * only ever count when they name exactly one person.
 */
import { shortLineFrom } from '$lib/server/list/task-standard';
import {
	EOD_ANYWHERE,
	experimentRefFromTag,
	spokenTrigger,
	tagMatches,
	titleInitials,
	type AllowlistConfig,
	type ParsedVoicenote
} from './parse';

export type NoteKind = 'eod' | 'experiment' | 'spike' | 'meeting' | 'review' | 'unsorted';
export const REFILE_KINDS = ['spike', 'meeting', 'eod', 'unsorted'] as const;

export interface Person {
	_id: string;
	username: string;
}
export type InitialsResolver = ((candidates: string[]) => { user: Person; initials: string } | null) & {
	/** Optional: the first candidate that matches more than one person (R3). */
	ambiguous?: (candidates: string[]) => string | null;
};

/**
 * Every 2–3 letter token where initials may stand: the first two tokens of the
 * title or of the transcript's lead-in, next to the EOD phrase, and after "for".
 * Used only to say "Initials JQ match two people" on a note nobody was named on.
 */
export function initialsCandidates(note: { title?: string | null; transcript?: string | null }): string[] {
	const out: string[] = [];
	const take = (t: string) => {
		if (/^[a-z]{2,3}$/i.test(t) && !KIND_WORDS[t.toLowerCase()] && !out.includes(t.toUpperCase())) out.push(t.toUpperCase());
	};
	for (const text of [note.title ?? '', (note.transcript ?? '').slice(0, 120)]) {
		const toks = headTokens(text, 2);
		if (toks.some((t) => KIND_WORDS[t.text.toLowerCase()])) toks.forEach((t) => take(t.text));
	}
	titleInitials(note.title ?? null).forEach(take);
	for (const m of `${note.title ?? ''} ${firstSentence(note.transcript)}`.matchAll(/(?:^|[^a-z0-9])for\s+([a-z]{2,3})(?![a-z0-9])/gi)) take(m[1]);
	return out;
}

export interface NoteClassification {
	kind: NoteKind;
	experimentRef: string | null;
	matchedBy: 'tag' | 'title' | 'spoken' | 'none';
	/** Person named by initials next to the kind word; null = the key's owner speaks. */
	speaker: Person | null;
	initials: string | null;
	/** Person named by "for <initials>" (spike / meeting only). */
	ownerHint: Person | null;
	/** The whole word "holding" or "general" was in the title (spike / meeting only). */
	ownerHintHolding: boolean;
	/** What is left of the title once the grammar words are taken out. */
	restTitle: string | null;
}

const KIND_WORDS: Record<string, 'spike' | 'meeting' | 'review'> = { spike: 'spike', meeting: 'meeting', mtg: 'meeting', review: 'review' };
const TOKEN = /[^\s\-–—:;,.\/|]+/g;
const EDGE_SEPS = /^[\s\-–—:;,.\/|]+|[\s\-–—:;,\/|]+$/g;

interface Token {
	text: string;
	start: number;
	end: number;
}

/** Leading tokens, with spoken-out initials ("J Q", "J.Q.") joined into one. */
function headTokens(text: string, max = 4): Token[] {
	const raw: Token[] = [];
	TOKEN.lastIndex = 0;
	let m: RegExpExecArray | null;
	while (raw.length < max * 3 && (m = TOKEN.exec(text))) raw.push({ text: m[0], start: m.index, end: m.index + m[0].length });
	const out: Token[] = [];
	for (let i = 0; i < raw.length; i++) {
		const t = { ...raw[i] };
		if (/^[a-z]$/i.test(t.text)) {
			let n = 1;
			while (n < 3 && raw[i + 1] && /^[a-z]$/i.test(raw[i + 1].text) && /^[\s.]*$/.test(text.slice(t.end, raw[i + 1].start))) {
				t.text += raw[i + 1].text;
				t.end = raw[i + 1].end;
				i++;
				n++;
			}
		}
		out.push(t);
	}
	return out.slice(0, max);
}

const clean = (s: string) => s.replace(/\s{2,}/g, ' ').replace(EDGE_SEPS, '').trim();

/** "for <initials>" naming a person, and the text with that phrase taken out. */
function findOwnerHint(text: string, resolve: InitialsResolver): { owner: Person; without: string } | null {
	const re = /(^|[^a-z0-9])for\s+([a-z]{2,3})(?![a-z0-9])/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text))) {
		const hit = resolve([m[2]]);
		if (hit) return { owner: hit.user, without: text.slice(0, m.index + m[1].length) + text.slice(m.index + m[0].length) };
	}
	return null;
}

const HOLDING_WORD = /(^|[^a-z0-9])(?:holding|general)(?![a-z0-9])/gi;

export function firstSentence(text: string | null | undefined): string {
	const t = (text ?? '').trim();
	if (!t) return '';
	const m = /^[\s\S]*?[.!?](?=\s|$)|^[^\n]+/.exec(t);
	return (m ? m[0] : t).trim();
}

interface GrammarHit {
	kind: 'spike' | 'meeting' | 'review';
	speaker: Person | null;
	initials: string | null;
	ownerHint: Person | null;
	ownerHintHolding: boolean;
	rest: string;
}

/** R6: the kind word is the first or second token; the other one may be the speaker's initials. */
export function kindGrammar(text: string | null, resolve: InitialsResolver): GrammarHit | null {
	if (!text) return null;
	const toks = headTokens(text, 2);
	const kindIdx = toks.findIndex((t) => KIND_WORDS[t.text.toLowerCase()]);
	if (kindIdx < 0) return null;
	const kind = KIND_WORDS[toks[kindIdx].text.toLowerCase()];
	const other = toks[1 - kindIdx];
	const hit = other && /^[a-z]{2,3}$/i.test(other.text) ? resolve([other.text]) : null;
	const cut = hit ? Math.max(toks[kindIdx].end, other.end) : toks[kindIdx].end;
	return { kind, speaker: hit?.user ?? null, initials: hit?.initials ?? null, ...hints(text.slice(cut), resolve) };
}

function hints(text: string, resolve: InitialsResolver) {
	let rest = text;
	const owner = findOwnerHint(rest, resolve);
	if (owner) rest = owner.without;
	HOLDING_WORD.lastIndex = 0;
	const ownerHintHolding = HOLDING_WORD.test(rest);
	if (ownerHintHolding) rest = rest.replace(HOLDING_WORD, '$1');
	return { ownerHint: owner?.owner ?? null, ownerHintHolding, rest: clean(rest) };
}

const none = { speaker: null, initials: null, ownerHint: null, ownerHintHolding: false, restTitle: null };

/**
 * R5: tags → title grammar → "EOD" anywhere in the title → spoken lead-ins →
 * transcript grammar → unsorted. Never returns null.
 */
export function classifyNote(
	note: Pick<ParsedVoicenote, 'title' | 'transcript' | 'tags'>,
	cfg: AllowlistConfig,
	resolve: InitialsResolver
): NoteClassification {
	const eod = (matchedBy: 'tag' | 'title' | 'spoken'): NoteClassification => {
		// R8: initials right after or right before the EOD phrase.
		const hit = resolve(titleInitials(note.title));
		return { ...none, kind: 'eod', experimentRef: null, matchedBy, speaker: hit?.user ?? null, initials: hit?.initials ?? null };
	};
	const title = kindGrammar(note.title, resolve);
	const withTranscriptHint = (g: GrammarHit): GrammarHit => {
		if (g.ownerHint) return g;
		const o = findOwnerHint(firstSentence(note.transcript), resolve);
		return o ? { ...g, ownerHint: o.owner } : g;
	};
	const fromGrammar = (g: GrammarHit, matchedBy: 'tag' | 'title' | 'spoken'): NoteClassification => ({
		kind: g.kind,
		experimentRef: null,
		matchedBy,
		speaker: g.speaker,
		initials: g.initials,
		ownerHint: g.ownerHint,
		ownerHintHolding: g.ownerHintHolding,
		restTitle: g.rest || null
	});

	// PRD 30 R4: `<initials> review [rest]`. It names nobody else and goes nowhere: no "for XX", no holding.
	const review = (g: GrammarHit, matchedBy: 'title' | 'spoken'): NoteClassification => ({ ...none, kind: 'review', experimentRef: null, matchedBy, speaker: g.speaker, initials: g.initials });

	// 1. Tags.
	const tagKind = note.tags.includes('spike') ? 'spike' : note.tags.includes('meeting') || note.tags.includes('mtg') ? 'meeting' : null;
	if (tagKind) {
		if (title && title.kind === tagKind) return fromGrammar(withTranscriptHint(title), 'tag');
		const h = withTranscriptHint({ kind: tagKind as 'spike' | 'meeting', speaker: null, initials: null, ...hints(note.title ?? '', resolve) });
		return fromGrammar(h, 'tag');
	}
	const matched = note.tags.filter((t) => cfg.tags.some((p) => tagMatches(t, p)));
	if (matched.length) {
		const expTag = matched.find((t) => experimentRefFromTag(t) && t !== 'eod');
		if (expTag) return { ...none, kind: 'experiment', experimentRef: experimentRefFromTag(expTag), matchedBy: 'tag' };
		return eod('tag');
	}

	// 2. Title grammar: needs a person (speaker or "for XX"). A review is always its speaker's own (PRD 30 R4).
	if (title?.kind === 'review') {
		if (title.speaker) return review(title, 'title');
	} else if (title) {
		const g = withTranscriptHint(title);
		if (g.speaker || g.ownerHint) return fromGrammar(g, 'title');
	}

	// 3. "EOD" / "end of day" anywhere in the title.
	if (note.title && EOD_ANYWHERE.test(note.title)) return eod('title');

	// 4. Spoken lead-ins on the title, then the transcript.
	if (cfg.spokenTriggers) {
		const s = spokenTrigger(note.title) ?? spokenTrigger(note.transcript);
		if (s?.kind === 'eod') return eod('spoken');
		if (s) return { ...none, kind: 'experiment', experimentRef: s.experimentRef, matchedBy: 'spoken' };
	}

	// 5. Transcript grammar (R7): always needs the speaker's initials.
	const head = (note.transcript ?? '').slice(0, 120);
	const spoken = kindGrammar(head, resolve);
	if (spoken?.speaker && spoken.kind === 'review') return review(spoken, 'spoken');
	if (spoken?.speaker) {
		// The item is named from the first sentence, without the lead-in.
		const sentence = kindGrammar(firstSentence(note.transcript), resolve);
		const g = sentence?.speaker ? sentence : spoken;
		return fromGrammar({ ...g, rest: g.rest.replace(/[.!?]+$/, '') }, 'spoken');
	}

	return { ...none, kind: 'unsorted', experimentRef: null, matchedBy: 'none' };
}

/**
 * PRD 30 D5, R14: only a reviewer reviews. A review note from anyone else is
 * stored as unsorted (its speaker is kept, so the inbox still shows whose it is).
 */
export function reviewersOnly(cls: NoteClassification, isReviewer: boolean): NoteClassification {
	return cls.kind === 'review' && !isReviewer ? { ...cls, kind: 'unsorted', matchedBy: 'none' } : cls;
}

/** Cut to `max` characters at a word boundary, with an ellipsis. */
export function cutTitle(text: string, max = 80): string {
	const t = text.replace(/\s+/g, ' ').trim();
	if (t.length <= max) return t;
	const head = t.slice(0, max - 1);
	const at = head.lastIndexOf(' ');
	return (at > max * 0.5 ? head.slice(0, at) : head).replace(/[\s,;:.\-–—]+$/, '') + '…';
}

/** R21: what the one item of a spike is called. */
export function spikeItemTitle(m: {
	restTitle?: string | null;
	title?: string | null;
	transcript?: string | null;
	matchedBy?: string | null;
	speakerName: string;
	day: string;
}): string {
	// A re-filed note never went through the grammar: its title is used as it stands.
	let base = (m.restTitle ?? (m.matchedBy === 'refiled' ? m.title : '') ?? '').trim();
	if (base.length < 3) base = firstSentence(m.transcript).replace(/[.!?]+$/, '');
	// PRD 14 A3: with no model to write it, the short line is the first sentence capped at nine words.
	base = cutTitle(shortLineFrom(base));
	return base || `Spike from ${m.speakerName} ${m.day}`;
}
