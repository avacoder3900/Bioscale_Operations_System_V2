import { describe, expect, it } from 'vitest';
import { normalizePartCategory } from './part-categories';

describe('normalizePartCategory', () => {
	it('stores known values in one spelling', () => {
		expect(normalizePartCategory('non-critical')).toBe('Non-Critical');
		expect(normalizePartCategory('NON CRITICAL')).toBe('Non-Critical');
		expect(normalizePartCategory('  critical ')).toBe('Critical');
		expect(normalizePartCategory('raw  material')).toBe('Raw Material');
		expect(normalizePartCategory('subassembly')).toBe('Subassembly');
	});

	it('keeps an unknown value as typed, trimmed', () => {
		expect(normalizePartCategory('  Optics  Bench ')).toBe('Optics Bench');
	});

	it('gives undefined for empty or missing', () => {
		expect(normalizePartCategory('')).toBeUndefined();
		expect(normalizePartCategory('   ')).toBeUndefined();
		expect(normalizePartCategory(null)).toBeUndefined();
	});
});
