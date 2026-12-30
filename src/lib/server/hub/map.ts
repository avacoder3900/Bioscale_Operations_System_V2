/**
 * The map (hub PRD 16 § 3): `docs/agent/MAP.md`, read when the app is built. People edit the
 * file; nothing generates it. The brief carries its text, cut at 8 KB.
 */
import mapText from '../../../../docs/agent/MAP.md?raw';

export const MAP_MAX_BYTES = 8 * 1024;
export const MAP_HEADINGS = [
	'## Repos',
	'## Where things live in BIMS',
	'## Docs an agent should read first',
	'## Skills and tools',
	'## People',
	'## Things that are not here'
] as const;

export const MAP_TEXT: string = String(mapText ?? '');
