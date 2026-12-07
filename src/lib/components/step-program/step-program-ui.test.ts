import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stepTextStyle } from './text-sizes';
import type { Step, StepProgram } from '$lib/step-program/types';
import { parseCompileForm, parseStepEdits, parseStructureEdit, parseRunMode } from './forms';
import { checkLabel, editableFields, findStep, getPath, groupSteps, isTerminalStepRun, signalMap, stepAnchor } from './step-view';

const reader = (o: Record<string, string>) => (k: string) => (k in o ? o[k] : null);

const BASE_FORM = {
	name: 'B14 Dry 2',
	robotId: 'r1',
	carts: '2',
	fluid: 'dry',
	liftMode: 'home',
	scanSource: 'ot2-scanner',
	lookahead: '1',
	finalHome: 'on',
	chainGrab: 'on'
};

describe('parseCompileForm', () => {
	it('parses a full form', () => {
		const r = parseCompileForm(reader(BASE_FORM));
		expect(r).toEqual({
			ok: true,
			value: {
				robotId: 'r1',
				name: 'B14 Dry 2',
				options: { carts: 2, fluid: 'dry', liftMode: 'home', finalHome: true, chainGrab: true, scanSource: 'ot2-scanner', lookahead: 1 }
			}
		});
	});
	it('unticked checkboxes are false', () => {
		const { finalHome: _f, chainGrab: _c, ...rest } = BASE_FORM;
		const r = parseCompileForm(reader(rest));
		expect(r.ok && r.value.options.finalHome).toBe(false);
		expect(r.ok && r.value.options.chainGrab).toBe(false);
	});
	it('safe height needs a Z', () => {
		expect(parseCompileForm(reader({ ...BASE_FORM, liftMode: 'safeHeight' })).ok).toBe(false);
		const r = parseCompileForm(reader({ ...BASE_FORM, liftMode: 'safeHeight', safeTravelZ: '120.5' }));
		expect(r.ok && r.value.options.safeTravelZ).toBe(120.5);
	});
	it('home mode ignores a typed Z', () => {
		const r = parseCompileForm(reader({ ...BASE_FORM, safeTravelZ: '100' }));
		expect(r.ok && 'safeTravelZ' in r.value.options).toBe(false);
	});
	it('refuses out-of-range values', () => {
		expect(parseCompileForm(reader({ ...BASE_FORM, carts: '0' })).ok).toBe(false);
		expect(parseCompileForm(reader({ ...BASE_FORM, carts: '25' })).ok).toBe(false);
		expect(parseCompileForm(reader({ ...BASE_FORM, carts: '1.5' })).ok).toBe(false);
		expect(parseCompileForm(reader({ ...BASE_FORM, lookahead: '9' })).ok).toBe(false);
		expect(parseCompileForm(reader({ ...BASE_FORM, fluid: 'water' })).ok).toBe(false);
		expect(parseCompileForm(reader({ ...BASE_FORM, name: '  ' })).ok).toBe(false);
		expect(parseCompileForm(reader({ ...BASE_FORM, scanSource: 'x' })).ok).toBe(false);
	});
	it('Cart Check Live adds nothing to the options; Pre-fetched adds the option and its max age', () => {
		const plain = parseCompileForm(reader(BASE_FORM));
		expect(parseCompileForm(reader({ ...BASE_FORM, cartCheck: 'live', cartCheckMaxAgeS: '900' }))).toEqual(plain);
		const r = parseCompileForm(reader({ ...BASE_FORM, cartCheck: 'prefetched', cartCheckMaxAgeS: '900' }));
		expect(r.ok && r.value.options).toMatchObject({ cartCheck: 'prefetched', cartCheckMaxAgeS: 900 });
		const d = parseCompileForm(reader({ ...BASE_FORM, cartCheck: 'prefetched' }));
		expect(d.ok && d.value.options.cartCheckMaxAgeS).toBe(1800);
		expect(parseCompileForm(reader({ ...BASE_FORM, cartCheck: 'prefetched', cartCheckMaxAgeS: '30' }))).toEqual({ ok: false, error: 'Snapshot Max Age Must Be 60 To 14400 s' });
		expect(parseCompileForm(reader({ ...BASE_FORM, cartCheck: 'x' })).ok).toBe(false);
	});
});

describe('parseStepEdits', () => {
	it('accepts numeric edits', () => {
		const r = parseStepEdits(JSON.stringify([{ track: 'ot2', stepId: 'a', path: 'to.z', value: 12.5 }]));
		expect(r).toEqual({ ok: true, value: [{ track: 'ot2', stepId: 'a', path: 'to.z', value: 12.5 }] });
	});
	it('refuses junk', () => {
		expect(parseStepEdits(null).ok).toBe(false);
		expect(parseStepEdits('[]').ok).toBe(false);
		expect(parseStepEdits('{').ok).toBe(false);
		expect(parseStepEdits(JSON.stringify([{ track: 'x', stepId: 'a', path: 'v', value: 1 }])).ok).toBe(false);
		expect(parseStepEdits(JSON.stringify([{ track: 'ot2', stepId: 'a', path: '__proto__.x', value: 1 }])).ok).toBe(false);
		expect(parseStepEdits(JSON.stringify([{ track: 'ot2', stepId: 'a', path: 'v', value: 'NaN' }])).ok).toBe(false);
		expect(parseStepEdits(JSON.stringify([{ track: 'ot2', stepId: 'a', path: 'v', value: null }])).ok).toBe(false);
	});
});

describe('parseStructureEdit', () => {
	it('moves and deletes', () => {
		expect(parseStructureEdit(reader({ op: 'moveUp', track: 'arm', stepId: 's1' }))).toEqual({ ok: true, value: { op: 'moveUp', track: 'arm', stepId: 's1' } });
		expect(parseStructureEdit(reader({ op: 'delete', track: 'ot2', stepId: 's1' })).ok).toBe(true);
	});
	it('inserts', () => {
		expect(parseStructureEdit(reader({ op: 'insertDelay', track: 'ot2', stepId: 's1', seconds: '2.5' }))).toEqual({
			ok: true,
			value: { op: 'insertAfter', track: 'ot2', afterStepId: 's1', step: { type: 'delay', label: 'Delay', seconds: 2.5 } }
		});
		expect(parseStructureEdit(reader({ op: 'insertNote', track: 'ot2', stepId: 's1', text: 'Hi' })).ok).toBe(true);
		expect(parseStructureEdit(reader({ op: 'insertPause', track: 'arm', stepId: 's1', message: 'Check Tip' })).ok).toBe(true);
	});
	it('refuses bad input', () => {
		expect(parseStructureEdit(reader({ op: 'insertDelay', track: 'ot2', stepId: 's1', seconds: '0' })).ok).toBe(false);
		expect(parseStructureEdit(reader({ op: 'insertNote', track: 'ot2', stepId: 's1', text: ' ' })).ok).toBe(false);
		expect(parseStructureEdit(reader({ op: 'delete', track: 'safeStop', stepId: 's1' })).ok).toBe(false);
		expect(parseStructureEdit(reader({ op: 'nuke', track: 'ot2', stepId: 's1' })).ok).toBe(false);
	});
	it('run mode', () => {
		expect(parseRunMode('step-program').ok).toBe(true);
		expect(parseRunMode('x').ok).toBe(false);
	});
});

const steps: Step[] = [
	{ id: 'h', label: 'Home', type: 'home', group: 'Start-Up' },
	{ id: 'l', label: 'Lift', type: 'lift', group: 'Start-Up' },
	{ id: 'm', label: 'Move', type: 'move', to: { x: 1, y: 2, z: 3 }, direct: true, zone: 'stage', group: 'Cart 1' },
	{ id: 's', label: 'Signal', type: 'signal', name: 'calibrated', group: 'Cart 1' },
	{
		id: 'if',
		label: 'If Fill',
		type: 'ifDecision',
		cart: 1,
		group: 'Cart 1',
		fill: [{ id: 'd', label: 'Delay', type: 'delay', seconds: 3 }],
		skip: [{ id: 'w', label: 'Wait', type: 'waitFor', name: 'clear:1' }]
	}
];

describe('step view', () => {
	it('editable fields only lists present numbers', () => {
		expect(editableFields(steps[1]).length).toBe(0); // lift without toZ
		expect(editableFields(steps[2]).map((f) => f.path)).toEqual(['to.x', 'to.y', 'to.z']);
		expect(editableFields({ id: 'f', label: 'Fire', type: 'fire', pin: 17, ms: 200 })).toEqual([{ path: 'ms', label: 'Pulse (ms)', value: 200, integer: true }]);
		expect(editableFields({ id: 'a', label: 'A', type: 'aspirate', volume: 10, flowRate: 3, well: 'A3', depth: 'tubeModel', draw: true }).map((f) => f.path)).toEqual(['volume', 'flowRate']);
	});
	it('finds nested steps and paths', () => {
		expect(findStep(steps, 'd')?.type).toBe('delay');
		expect(findStep(steps, 'nope')).toBeNull();
		expect(getPath(steps[2], 'to.z')).toBe(3);
		expect(getPath(steps[2], 'to.q.r')).toBeUndefined();
	});
	it('groups consecutive steps', () => {
		expect(groupSteps(steps).map((g) => [g.group, g.steps.length])).toEqual([
			['Start-Up', 2],
			['Cart 1', 3]
		]);
	});
	it('pairs signals across tracks', () => {
		const program = { tracks: { ot2: steps, arm: [{ id: 'aw', label: 'Wait', type: 'waitFor', name: 'calibrated' }, { id: 'as', label: 'Sig', type: 'signal', name: 'clear:1' }] }, safeStop: [] } as unknown as StepProgram;
		const m = signalMap(program);
		expect(m.get('calibrated')).toEqual({ signals: [{ track: 'ot2', stepId: 's', label: 'Signal' }], waits: [{ track: 'arm', stepId: 'aw', label: 'Wait' }] });
		expect(m.get('clear:1')?.waits[0].track).toBe('ot2');
	});
	it('labels', () => {
		expect(checkLabel({ checkOk: true, errorCount: 0 })).toBe('Ok');
		expect(checkLabel({ checkOk: false, errorCount: 1 })).toBe('1 Error');
		expect(checkLabel({ checkOk: false, errorCount: 3 })).toBe('3 Errors');
		expect(stepAnchor('ot2.c2.fill b1')).toBe('step-ot2.c2.fill_b1');
		expect(isTerminalStepRun('paused')).toBe(false);
		expect(isTerminalStepRun('failed')).toBe(true);
	});
});

describe('text sizes', () => {
	const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf-8');
	const used = (src: string, prefix: string) => [...new Set([...src.matchAll(new RegExp(`var\\(--${prefix}-([a-z-]+)\\)`, 'g'))].map((m) => m[1]))];

	it('every --sp- variable the Teach pages use is defined', () => {
		const defined = new Set(stepTextStyle().split('; ').map((d) => d.split(':')[0].trim()));
		const files = [
			'src/routes/manufacturing/cart-mfg/robot-arm/teach/+layout.svelte',
			'src/routes/manufacturing/cart-mfg/robot-arm/teach/step-programs/+page.svelte',
			'src/routes/manufacturing/cart-mfg/robot-arm/teach/step-programs/[id]/+page.svelte',
			'src/lib/components/step-program/StepCard.svelte',
			'src/lib/components/step-program/CheckPanel.svelte'
		];
		let seen = 0;
		for (const f of files)
			for (const name of used(read(f), 'sp')) {
				seen++;
				expect(defined.has(`--sp-${name}`), `${f}: --sp-${name}`).toBe(true);
			}
		expect(seen).toBeGreaterThan(20);
	});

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
		for (const [file, section] of [
			['src/lib/components/step-program/StepRunPanel.svelte', 'step'],
			['src/lib/components/step-program/RunModeSection.svelte', 'runmode']
		] as const) {
			const b = block(section);
			expect(b, section).not.toBe('');
			const names = used(read(file), section);
			expect(names.length, file).toBeGreaterThan(4);
			for (const name of names) expect(new RegExp(`(^|\\s)'?${name}'?:`).test(b), `${file}: --${section}-${name}`).toBe(true);
		}
	});
});
