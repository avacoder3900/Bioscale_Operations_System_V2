import { describe, expect, it } from 'vitest';
import {
	allPartsScanned,
	answerFor,
	bucketLabel,
	buildProgress,
	buildStatus,
	checksLeft,
	finalSubassembly,
	sectionChecked,
	sectionsToCheck,
	currentStep,
	deducts,
	partsLeft,
	partsProgress,
	requiredSections,
	sectionConfirmed,
	serialFor,
	serialsLeft,
	serialReady,
	materialForField,
	findStepForPart,
	firstOpenSection,
	liveScan,
	neededProcedureIds,
	normalizeBucketCode,
	scanKey,
	scannedKeys,
	sectionsUsingPart,
	stepNeed,
	stepTitle,
	tabLabel,
	type WiLike
} from './progress';

const wi: WiLike = {
	sections: [
		{
			number: 0,
			type: 'setup',
			title: 'Cleaning and Setup',
			steps: [
				{ _id: 's0a', stepNumber: 1, title: 'Wipe the work surface.', materials: [{ _id: 't1', kind: 'supply', name: '70% Alcohol Wipes' }] },
				{ _id: 's0b', stepNumber: 2, title: 'Attach ESD wrist strap.', requiresEsd: true }
			]
		},
		{
			number: 1,
			type: 'subassembly',
			title: 'Mainboard',
			tabLabel: 'Electronics',
			steps: [
				{
					_id: 's1a',
					stepNumber: 1,
					title: 'Attach the Upper Magnet Bracket.',
					materials: [
						{ _id: 'm1', kind: 'part', partNumber: 'PT-SPU-012', partDefinitionId: 'pd12', name: 'Upper Magnet Bracket', quantity: 1 },
						{ _id: 'm2', kind: 'part', partNumber: 'PT-SPU-029', partDefinitionId: 'pd29', name: 'M3 x 10 mm SHCS', quantity: 2 },
						{ _id: 'm3', kind: 'tool', partNumber: 'TOOL-SPU-025', name: 'Hex 2.5 Screwdriver' }
					]
				},
				{
					_id: 's1b',
					stepNumber: 2,
					title: '',
					instructionsText: 'Attach Main Board Fuse to Main Board.\nPress firmly.',
					materials: [
						{ _id: 'm4', kind: 'part', partNumber: 'PT-SPU-029', partDefinitionId: 'pd29', name: 'M3 x 10 mm SHCS', quantity: 1 },
						{ _id: 'm5', kind: 'part', partNumber: 'PT-SPU-053', partDefinitionId: null, name: 'Main Board Fuse' }
					]
				}
			]
		}
	]
};

describe('normalizeBucketCode', () => {
	it('reduces a bucket QR code to its UUID in lower case, from a bare UUID or a link', () => {
		expect(normalizeBucketCode('Fbc6f691-28dd-4741-a778-db1835f55fca')).toBe('fbc6f691-28dd-4741-a778-db1835f55fca');
		expect(normalizeBucketCode(' 01883D73-E4DC-4530-B82A-54555D4C500F ')).toBe('01883d73-e4dc-4530-b82a-54555d4c500f');
		expect(normalizeBucketCode('https://example.test/b/01883d73-e4dc-4530-b82a-54555d4c500f?x=1')).toBe('01883d73-e4dc-4530-b82a-54555d4c500f');
	});

	it('upper-cases any other label and rejects things that cannot be labels', () => {
		expect(normalizeBucketCode(' bkt-000123 ')).toBe('BKT-000123');
		expect(normalizeBucketCode('')).toBeNull();
		expect(normalizeBucketCode('BKT 001')).toBeNull();
		expect(normalizeBucketCode('x'.repeat(65))).toBeNull();
	});

	it('names buckets by number, falling back to the code for older builds', () => {
		expect(bucketLabel({ bucketNumber: 2, bucketCode: 'fbc6f691-28dd-4741-a778-db1835f55fca' })).toBe('Bucket 2');
		expect(bucketLabel({ number: 3 })).toBe('Bucket 3');
		expect(bucketLabel({ bucketCode: 'BKT-001' })).toBe('Bucket BKT-001');
	});
});

describe('stepTitle', () => {
	it('falls back to the first line of the instructions, then to a placeholder', () => {
		expect(stepTitle(wi.sections[1].steps[1])).toBe('Attach Main Board Fuse to Main Board.');
		expect(stepTitle({ _id: 'x', stepNumber: 9 })).toBe('Untitled step');
	});
});

describe('deducts', () => {
	it('only deducts catalog-linked parts that are not opted out', () => {
		expect(deducts({ _id: 'a', kind: 'part', name: 'x', partDefinitionId: 'p' })).toBe(true);
		expect(deducts({ _id: 'a', kind: 'part', name: 'x', partDefinitionId: null })).toBe(false);
		expect(deducts({ _id: 'a', kind: 'part', name: 'x', partDefinitionId: 'p', deductFromInventory: false })).toBe(false);
	});
});

describe('findStepForPart', () => {
	const section = wi.sections[1];

	it('routes a part to the first step that still needs it', () => {
		const hit = findStepForPart(section, { scans: [] }, { partDefinitionId: 'pd29' });
		expect(hit.kind === 'found' && hit.step._id).toBe('s1a');
	});

	it('moves on to the next step only once every part of the current one is in, matching by part number too', () => {
		const partial = { scans: [{ stepId: 's1a', materialId: 'm2' }] };
		expect(currentStep(section, partial)?._id).toBe('s1a');
		expect(partsLeft(section.steps[0], partial).map((m) => m._id)).toEqual(['m1']);
		const out = findStepForPart(section, partial, { partNumber: 'pt-spu-029' });
		expect(out.kind === 'out-of-order' && [out.current._id, out.step._id]).toEqual(['s1a', 's1b']);

		// every part in, but the step still waits for the badge scan that finishes it
		const scannedOnly = { scans: ['m1', 'm2'].map((materialId) => ({ stepId: 's1a', materialId })) };
		expect(currentStep(section, scannedOnly)?._id).toBe('s1a');
		expect(stepNeed(section.steps[0], scannedOnly)).toEqual({ kind: 'finish' });
		const full = { ...scannedOnly, completedSteps: [{ stepId: 's1a', how: 'badge' }] };
		expect(currentStep(section, full)?._id).toBe('s1b');
		const hit = findStepForPart(section, full, { partNumber: 'pt-spu-029' });
		expect(hit.kind === 'found' && hit.material._id).toBe('m4');
	});

	it('refuses a later step’s part while the current step still needs parts', () => {
		const hit = findStepForPart(section, { scans: [] }, { partNumber: 'PT-SPU-053' });
		expect(hit.kind).toBe('out-of-order');
	});

	it('says when every part in the section is in, and confirms sections from completed steps', () => {
		const all = { scans: [['s1a', 'm1'], ['s1a', 'm2'], ['s1b', 'm4'], ['s1b', 'm5']].map(([stepId, materialId]) => ({ stepId, materialId })) };
		expect(currentStep(section, all)?._id).toBe('s1a'); // parts in; badge scans still to come
		expect(findStepForPart(section, all, { partDefinitionId: 'pd29' }).kind).toBe('already-scanned');
		const finished = { ...all, completedSteps: [{ stepId: 's1a', how: 'badge' }, { stepId: 's1b', how: 'badge' }] };
		expect(currentStep(section, finished)).toBeNull();
		expect(findStepForPart(section, finished, { partDefinitionId: 'pd29' }).kind).toBe('section-scanned');
		expect(partsProgress(wi.sections, all)).toEqual({ scanned: 4, total: 4 });
		expect(sectionConfirmed(section, all)).toBe(false);
		// badge-finished steps alone do not confirm a section: a second operator's badge does
		expect(sectionConfirmed(section, finished)).toBe(false);
		expect(sectionConfirmed(section, { ...finished, confirmations: [{ sectionNumber: section.number }] })).toBe(true);
		// builds from before second-operator confirmation: "Confirm section" wrote every step as how 'section'
		expect(sectionConfirmed(section, { completedSteps: [{ stepId: 's1a', how: 'section' }, { stepId: 's1b', how: 'section' }] })).toBe(true);
		expect(currentStep(wi.sections[0], {}, wi)).toBeNull(); // Setup: no parts and no badge scans — confirmed as a whole
		expect(currentStep(section, finished, wi)).toBeNull();
	});

	it('counts a scan still in flight as taken, so a double-fired scanner cannot claim twice', () => {
		const build = { scans: [{ stepId: 's1a', materialId: 'm1', status: 'pending' }] };
		expect(findStepForPart(section, build, { partDefinitionId: 'pd12' }).kind).toBe('already-scanned');
	});

	it('says when the part is not used in this section', () => {
		expect(findStepForPart(wi.sections[0], { scans: [] }, { partDefinitionId: 'pd12' }).kind).toBe('not-in-section');
		expect(sectionsUsingPart(wi, { partDefinitionId: 'pd12' }).map((s) => s.number)).toEqual([1]);
	});
});

describe('completion', () => {
	it('needs every part on the step scanned, and ignores scans still in flight', () => {
		const step = wi.sections[1].steps[0];
		const half = { scans: [{ stepId: 's1a', materialId: 'm1', status: 'recorded' }, { stepId: 's1a', materialId: 'm2', status: 'pending' }] };
		expect(allPartsScanned(step, scannedKeys(half, { recordedOnly: true }))).toBe(false);
		expect(allPartsScanned(step, scannedKeys(half))).toBe(true);
		expect(scannedKeys(half).has(scanKey('s1a', 'm1'))).toBe(true);
	});

	it('reports status and the first open section from completed steps', () => {
		expect(buildStatus(wi, {})).toEqual({ label: 'Not started', tone: 'idle' });
		const setupDone = { completedSteps: [{ stepId: 's0a' }, { stepId: 's0b' }] };
		expect(buildProgress(wi, setupDone)).toEqual({ done: 2, total: 4 });
		expect(firstOpenSection(wi, setupDone)?.number).toBe(1);
		expect(buildStatus(wi, setupDone)).toEqual({ label: 'In progress · Electronics', tone: 'active' });
		const all = { completedSteps: ['s0a', 's0b', 's1a', 's1b'].map((stepId) => ({ stepId })) };
		expect(buildStatus(wi, all).label).toBe('Complete');
	});

	it('frees the slot of an undone scan, but holds it while the undo is in flight', () => {
		const section = wi.sections[1];
		const undone = { scans: [{ stepId: 's1a', materialId: 'm1', status: 'undone' }] };
		expect(scannedKeys(undone).size).toBe(0);
		const hit = findStepForPart(section, undone, { partDefinitionId: 'pd12' });
		expect(hit.kind === 'found' && hit.material._id).toBe('m1');
		const undoing = { scans: [{ stepId: 's1a', materialId: 'm1', status: 'undoing' }] };
		expect(findStepForPart(section, undoing, { partDefinitionId: 'pd12' }).kind).toBe('already-scanned');
		expect(scannedKeys(undoing, { recordedOnly: true }).size).toBe(0);
		const rescanned = [{ stepId: 's1a', materialId: 'm1', status: 'undone', n: 1 }, { stepId: 's1a', materialId: 'm1', status: 'recorded', n: 2 }];
		expect(liveScan(rescanned, 's1a', 'm1')?.n).toBe(2);
	});

	it('reports cancelled builds as cancelled, and a build whose only scan was undone as not started', () => {
		expect(buildStatus(wi, { status: 'cancelled', completedSteps: [{ stepId: 's0a' }] })).toEqual({ label: 'Cancelled', tone: 'cancelled' });
		expect(buildStatus(wi, { scans: [{ stepId: 's1a', materialId: 'm1', status: 'undone' }] }).label).toBe('Not started');
	});

	it('ignores completed steps that were later deleted from the WI', () => {
		expect(buildProgress(wi, { completedSteps: [{ stepId: 'gone' }, { stepId: 's0a' }] })).toEqual({ done: 1, total: 4 });
	});
});

describe('Yes/No questions and procedures', () => {
	const wiQ: WiLike = {
		sections: [
			{
				_id: 'sec2', number: 2, type: 'subassembly', title: 'Heater Block', steps: [
					{ _id: 'h1', stepNumber: 1, title: 'Create magnet chain', materials: [{ _id: 'mm', kind: 'part', partDefinitionId: 'pdm', partNumber: 'PT-M', name: 'Magnets' }] },
					{ _id: 'h4', stepNumber: 4, title: 'Add Heat Shield', branch: { question: 'Is the heat shield already on the heater block?', noSectionId: 'proc' } },
					{ _id: 'h5', stepNumber: 5, title: 'Next', materials: [{ _id: 'mz', kind: 'part', partDefinitionId: 'pdz', partNumber: 'PT-Z', name: 'Z' }] }
				]
			},
			{ _id: 'proc', number: 3, type: 'procedure', title: 'Cricut: Heat Shield', steps: [{ _id: 'c1', stepNumber: 1, title: 'Take a cricut mat' }] }
		]
	};
	const sec = wiQ.sections[0];
	const chain = { stepId: 'h1', materialId: 'mm' };

	it('names a procedure by its title and leaves it out until it is needed', () => {
		expect(tabLabel(wiQ.sections[1])).toBe('Cricut: Heat Shield');
		expect(requiredSections(wiQ, {}).map((s) => s._id)).toEqual(['sec2']);
		expect(buildProgress(wiQ, {}).total).toBe(3);
	});

	it('asks the question in order: it blocks later parts until answered', () => {
		const b = { scans: [chain], completedSteps: [{ stepId: 'h1', how: 'badge' }] };
		expect(currentStep(sec, b, wiQ)?._id).toBe('h4');
		expect(stepNeed(sec.steps[1], b, wiQ)).toEqual({ kind: 'answer', question: 'Is the heat shield already on the heater block?' });
		const hit = findStepForPart(sec, b, { partNumber: 'PT-Z' }, wiQ);
		expect(hit.kind === 'out-of-order' && hit.current._id).toBe('h4');
	});

	it('Yes: the step is done and the procedure is not needed', () => {
		const b = { scans: [chain], answers: [{ stepId: 'h4', answer: 'yes' }], completedSteps: [{ stepId: 'h1', how: 'badge' }] };
		expect(answerFor(b, 'h4')).toBe('yes');
		expect(stepNeed(sec.steps[1], b, wiQ)).toEqual({ kind: 'finish' }); // answered: the badge scan closes it
		expect(currentStep(sec, { ...b, completedSteps: [...b.completedSteps, { stepId: 'h4', how: 'badge' }] }, wiQ)?._id).toBe('h5');
		expect(neededProcedureIds(wiQ, b).size).toBe(0);
	});

	it('No: the procedure is needed, and the step waits until it is confirmed', () => {
		const b = { scans: [chain], answers: [{ stepId: 'h4', answer: 'no' }], completedSteps: [{ stepId: 'h1', how: 'badge' }] };
		expect(stepNeed(sec.steps[1], b, wiQ)).toEqual({ kind: 'procedure', sectionId: 'proc' });
		expect(requiredSections(wiQ, b).map((s) => s._id)).toEqual(['sec2', 'proc']);
		expect(buildProgress(wiQ, b).total).toBe(4);
		expect(firstOpenSection(wiQ, b)?._id).toBe('sec2');
		// the procedure counts once its step is badge-finished AND a second operator confirmed it
		const procDone = { ...b, completedSteps: [...b.completedSteps, { stepId: 'c1', how: 'badge' }] };
		expect(stepNeed(sec.steps[1], procDone, wiQ)).toEqual({ kind: 'procedure', sectionId: 'proc' });
		const procConfirmed = { ...procDone, confirmations: [{ sectionNumber: 3 }] };
		expect(stepNeed(sec.steps[1], procConfirmed, wiQ)).toEqual({ kind: 'finish' });
		const done = { ...procConfirmed, completedSteps: [...procConfirmed.completedSteps, { stepId: 'h4', how: 'badge' }] };
		expect(currentStep(sec, done, wiQ)?._id).toBe('h5');
	});
});

describe('DHR serial numbers', () => {
	const wiS: WiLike = {
		sections: [
			{
				_id: 'secS', number: 1, type: 'subassembly', title: 'Bottom', steps: [
					{ _id: 'm1', stepNumber: 1, title: 'Attach pulley to stepper motor', dhrFields: ['Stepper Motor'], materials: [{ _id: 'mo', kind: 'part', partDefinitionId: 'pdo', partNumber: 'PT-SPU-016', name: 'Stepper Motor' }] },
					{ _id: 'm2', stepNumber: 2, title: 'Insert the Stage Board', dhrFields: ['Stage Board'], branch: { question: 'Is the shield fitted?', noSectionId: 'nowhere' } },
					{ _id: 'm3', stepNumber: 3, title: 'Next', materials: [{ _id: 'mz', kind: 'part', partDefinitionId: 'pdz', partNumber: 'PT-Z', name: 'Z' }] }
				]
			}
		]
	};
	const sec = wiS.sections[0];
	const motor = { stepId: 'm1', materialId: 'mo' };

	it('needs the serial number after the parts are scanned, and blocks later steps until it is typed', () => {
		expect(stepNeed(sec.steps[0], {}, wiS)?.kind).toBe('parts');
		const scanned = { scans: [motor] };
		expect(stepNeed(sec.steps[0], scanned, wiS)).toEqual({ kind: 'serial', fields: ['Stepper Motor'] });
		expect(serialsLeft(sec.steps[0], scanned)).toEqual(['Stepper Motor']);
		expect(currentStep(sec, scanned, wiS)?._id).toBe('m1');
		const hit = findStepForPart(sec, scanned, { partNumber: 'PT-Z' }, wiS);
		expect(hit.kind === 'out-of-order' && hit.current._id).toBe('m1');
	});

	it('a recorded serial satisfies the step; a step with a question needs its serial before the answer', () => {
		const b = { scans: [motor], serials: [{ stepId: 'm1', field: 'Stepper Motor', serial: 'SM-123' }] };
		expect(serialFor(b, 'm1', 'Stepper Motor')).toBe('SM-123');
		expect(stepNeed(sec.steps[0], b, wiS)).toEqual({ kind: 'finish' });
		const m1Done = { ...b, completedSteps: [{ stepId: 'm1', how: 'badge' }] };
		expect(currentStep(sec, m1Done, wiS)?._id).toBe('m2');
		expect(stepNeed(sec.steps[1], m1Done, wiS)).toEqual({ kind: 'serial', fields: ['Stage Board'] });
		const withBoard = { ...m1Done, serials: [...b.serials, { stepId: 'm2', field: 'Stage Board', serial: 'SB-9' }] };
		expect(stepNeed(sec.steps[1], withBoard, wiS)?.kind).toBe('answer');
	});

	it('asks for a serial as soon as its own part is scanned, even while other parts of the step remain', () => {
		const rail: WiLike = {
			sections: [{ _id: 'r', number: 1, type: 'subassembly', title: 'Rail', steps: [
				{ _id: 'r1', stepNumber: 1, title: 'Linear Rail Assembly', dhrFields: ['Linear Rail Assembly'], materials: [
					{ _id: 'lra', kind: 'part', partDefinitionId: 'pdl', partNumber: 'PT-SPU-028', name: 'Linear Rail Assembly' },
					{ _id: 'scr', kind: 'part', partDefinitionId: 'pds', partNumber: 'PT-SPU-030', name: 'M3.12 x 12 mm - Torx Plastic Thread-Forming' }
				] }
			] }]
		};
		const step = rail.sections[0].steps[0];
		expect(materialForField(step, 'Linear Rail Assembly')?._id).toBe('lra');
		expect(serialReady(step, {}, 'Linear Rail Assembly')).toBe(false);
		const railScanned = { scans: [{ stepId: 'r1', materialId: 'lra' }] };
		expect(serialReady(step, railScanned, 'Linear Rail Assembly')).toBe(true); // the rail is in: ask now
		expect(stepNeed(step, railScanned, rail)?.kind).toBe('parts'); // screws still to scan, in parallel
		const all = { scans: [...railScanned.scans, { stepId: 'r1', materialId: 'scr' }] };
		expect(stepNeed(step, all, rail)).toEqual({ kind: 'serial', fields: ['Linear Rail Assembly'] });
	});
});

describe('checks before the final sub-assembly', () => {
	const sub = (number: number) => ({ number, type: 'subassembly', steps: [{ _id: `c${number}`, stepNumber: 1 }] });
	const five: WiLike = { sections: [{ number: 0, type: 'setup', steps: [{ _id: 'c0', stepNumber: 1 }] }, sub(1), sub(2), sub(3), { _id: 'p', number: 9, type: 'procedure', steps: [{ _id: 'cp', stepNumber: 1 }] }] };
	const confirmed = (...n: number[]) => n.map((sectionNumber) => ({ sectionNumber }));

	it('takes the last sub-assembly as the final one and checks every sub-assembly before it', () => {
		expect(finalSubassembly(five)?.number).toBe(3);
		expect(sectionsToCheck(five).map((s) => s.number)).toEqual([1, 2]);
	});

	it('has nothing to check on a work instruction with a single sub-assembly', () => {
		expect(finalSubassembly(wi)).toBeNull();
		expect(sectionsToCheck(wi)).toEqual([]);
		expect(checksLeft(wi, {})).toEqual([]);
	});

	it('leaves a sub-assembly unchecked until its check is recorded', () => {
		const build = { confirmations: confirmed(1, 2), finalChecks: confirmed(1) };
		expect(sectionChecked(five.sections[1], build)).toBe(true);
		expect(checksLeft(five, build).map((s) => s.number)).toEqual([2]);
		expect(checksLeft(five, { ...build, finalChecks: confirmed(1, 2) })).toEqual([]);
	});

	it('does not count a check on a sub-assembly that is no longer confirmed', () => {
		const build = { confirmations: confirmed(2), finalChecks: confirmed(1, 2) };
		expect(sectionChecked(five.sections[1], build)).toBe(false);
		expect(checksLeft(five, build).map((s) => s.number)).toEqual([1]);
	});
});
