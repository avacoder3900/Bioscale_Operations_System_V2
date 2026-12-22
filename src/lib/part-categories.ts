// Part master classification values (PartDefinition.category).
//
// The field was free text, so the catalog drifted into spellings that mean the
// same thing ("Non-Critical" and "non-critical"), which splits every report
// grouped by classification. Forms offer these lists and every write goes
// through normalizePartCategory(), so a known value is always stored one way.

/** SPU parts: how much the part matters to device function. */
export const SPU_PART_CLASSIFICATIONS = ['Critical', 'Non-Critical'] as const;

/** Cartridge-line parts. */
export const CARTRIDGE_PART_CATEGORIES = ['Cartridge Part', 'Raw Material', 'Consumable', 'Wax Component'] as const;

const CANONICAL = [...SPU_PART_CLASSIFICATIONS, ...CARTRIDGE_PART_CATEGORIES, 'Subassembly'];

const key = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, ' ').trim();

const BY_KEY = new Map(CANONICAL.map((c) => [key(c), c]));

/**
 * Trim, collapse spaces, and store a known value in its one canonical spelling.
 * An unknown value is kept as typed (trimmed); empty gives undefined.
 */
export function normalizePartCategory(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	const cleaned = raw.replace(/\s+/g, ' ').trim();
	if (!cleaned) return undefined;
	return BY_KEY.get(key(cleaned)) ?? cleaned;
}
