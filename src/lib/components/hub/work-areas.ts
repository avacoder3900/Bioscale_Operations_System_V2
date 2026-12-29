/**
 * Work areas (PRD 11 §5.1, §6 R1–R4) — the pure, browser-safe part: names, labels, the
 * one line the Spawn dialog shows, the extra permission an area needs, and the tag →
 * area suggestion. No imports, so both the server check
 * (`$lib/server/hub/work-areas`) and `WorkAreaPicker.svelte` use the same table.
 */
export const WORK_AREAS = ['none', 'bims', 'firmware', 'analysis', 'docs'] as const;
export type WorkArea = (typeof WORK_AREAS)[number];

export const isWorkArea = (v: unknown): v is WorkArea =>
	typeof v === 'string' && (WORK_AREAS as readonly string[]).includes(v);

/** Every session needs this one (00-contracts.md). */
export const AGENT_RUN_PERMISSION = 'agent:run';

/** R4: the extra permission an area needs on top of `agent:run`; null = `agent:run` is enough. */
export const WORK_AREA_PERMISSION: Record<WorkArea, string | null> = {
	none: null,
	bims: null,
	docs: null,
	firmware: 'agent:run:firmware',
	analysis: 'agent:run:analysis'
};

/** Short label for cards and the sessions table (§8). `none` shows nothing on a card. */
export const WORK_AREA_LABEL: Record<WorkArea, string> = {
	none: 'None',
	bims: 'BIMS',
	firmware: 'Firmware',
	analysis: 'Analysis',
	docs: 'Docs'
};

/** The line under the picker saying what the session will have (§8). */
export const WORK_AREA_SUMMARY: Record<WorkArea, string> = {
	none: 'None: an empty folder. No repo, no keys, no database.',
	bims: 'BIMS: its own branch of the BIMS repo and the local development database. No production keys.',
	firmware: 'Firmware: the firmware repo, build and unit tests only. No serial ports, no field devices.',
	analysis: 'Analysis: read-only database login. No write access. No repo.',
	docs: 'Docs: a folder for documents and the BIMS document and list tools. No database login.'
};

/** R3: first matching tag wins, in this order. A suggestion only — the person confirms. */
const TAG_SUGGESTIONS: [tag: string, area: WorkArea][] = [
	['firmware', 'firmware'],
	['software', 'bims'],
	['analysis', 'analysis'],
	['data', 'analysis'],
	['sop', 'docs'],
	['wi', 'docs'],
	['doc', 'docs']
];

/** R3: an area suggested by the item's tags, or null. Never applied automatically. */
export function suggestWorkArea(tags: readonly string[] | null | undefined): WorkArea | null {
	const have = new Set((tags ?? []).map((t) => String(t).trim().toLowerCase()));
	for (const [tag, area] of TAG_SUGGESTIONS) if (have.has(tag)) return area;
	return null;
}
