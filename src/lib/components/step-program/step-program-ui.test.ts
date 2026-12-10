import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isTerminalStepRun } from './step-view';

describe('step view', () => {
	it('labels', () => {
		expect(isTerminalStepRun('paused')).toBe(false);
		expect(isTerminalStepRun('failed')).toBe(true);
	});
});

describe('text sizes', () => {
	const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf-8');
	const used = (src: string, prefix: string) => [...new Set([...src.matchAll(new RegExp(`var\\(--${prefix}-([a-z-]+)\\)`, 'g'))].map((m) => m[1]))];

	it('every --step- and --runmode- variable the Run tab panels use is in RUN_TEXT', () => {
		const page = read('src/routes/manufacturing/cart-mfg/robot-arm/run/+page.svelte');
		// The RUN_TEXT entry "\t\t<section>: {" up to its closing "\t\t}" (the file has CRLF line ends).
		const block = (section: string) => {
			const lines = page.split(/\r?\n/);
			const start = lines.indexOf(`\t\t${section}: {`);
			if (start < 0) return '';
			const end = lines.findIndex((l, i) => i > start && /^\t\t\}/.test(l));
			return lines.slice(start + 1, end).join('\n');
		};
		for (const [file, section, min] of [
			['src/lib/components/step-program/StepRunPanel.svelte', 'step', 5],
			['src/lib/components/step-program/RunModeSection.svelte', 'runmode', 2]
		] as const) {
			const b = block(section);
			expect(b, section).not.toBe('');
			const names = used(read(file), section);
			expect(names.length, file).toBeGreaterThanOrEqual(min);
			for (const name of names) expect(new RegExp(`(^|\\s)'?${name}'?:`).test(b), `${file}: --${section}-${name}`).toBe(true);
		}
	});
});
