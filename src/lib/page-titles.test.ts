import { describe, expect, it } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGE_TITLES, fallbackParts, pageTitle } from './page-titles';

const ROUTES = fileURLToPath(new URL('../routes', import.meta.url));

function pageRouteIds(dir = ROUTES): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) out.push(...pageRouteIds(full));
		else if (name === '+page.svelte') {
			const rel = relative(ROUTES, dir).split(sep).join('/');
			out.push(rel ? `/${rel}` : '/');
		}
	}
	return out;
}

describe('page titles', () => {
	const routes = pageRouteIds();

	it('names every page', () => {
		expect(routes.filter((r) => !PAGE_TITLES[r])).toEqual([]);
	});

	it('has no entries for pages that no longer exist', () => {
		expect(Object.keys(PAGE_TITLES).filter((r) => !routes.includes(r))).toEqual([]);
	});

	it('capitalizes every word and keeps titles to three parts', () => {
		for (const [route, { parts }] of Object.entries(PAGE_TITLES)) {
			expect(parts.length, route).toBeGreaterThan(0);
			expect(parts.length, route).toBeLessThanOrEqual(3);
			for (const p of parts) expect(p, route).toMatch(/^[^a-z]/);
		}
	});

	it('puts the most specific part first', () => {
		expect(pageTitle('/manufacturing/cart-mfg/robot-arm/run')).toBe('Run · Robot Arm · Cart Mfg');
	});

	it('swaps the generic part for the record id when one is loaded, and keeps it when not', () => {
		PAGE_TITLES['/__test/[x]'] = {
			parts: ['Edit', 'Thing', 'Area'],
			id: (d) => d.thing?.name,
			at: 1
		};
		expect(pageTitle('/__test/[x]', { thing: { name: 'T-7' } })).toBe('Edit · T-7 · Area');
		expect(pageTitle('/__test/[x]', {})).toBe('Edit · Thing · Area');
		PAGE_TITLES['/__test/[x]'].id = () => {
			throw new Error('boom');
		};
		expect(pageTitle('/__test/[x]', {})).toBe('Edit · Thing · Area');
		delete PAGE_TITLES['/__test/[x]'];
	});

	it('derives a title from the URL for unlisted routes', () => {
		expect(fallbackParts('/manufacturing/cart-mfg/(robots)/new-thing/[id]')).toEqual([
			'New Thing',
			'Cart Mfg',
			'Manufacturing'
		]);
		expect(pageTitle(null)).toBe('BIMS');
	});
});
