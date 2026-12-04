/**
 * Text sizes for the Step Program pages (Teach ▸ Step Programs, STEP-PROGRAM-1 §10).
 *
 * Same scheme as ARM_TEXT ($lib/robot-arm/text-sizes.ts) and RUN_TEXT on the Run tab:
 * each entry becomes the CSS variable --sp-<bubble>-<name>, set on the Teach layout,
 * and only that text uses it. The comment beside each size lists the text it sizes.
 * ‹name› is a value the page fills in.
 */
export const STEP_TEXT = {
	// Teach sub-tabs
	tabs: {
		button: '12px' // Library, Step Programs
	},
	// Teach ▸ Step Programs list
	list: {
		heading: '16px', // Step Programs, New Step Program
		table: '14px', // Name, Robot, Fluid, Carts, Check, Updated, ‹name›, Ok / ‹n› Errors, Archived
		toggle: '13px', // Show Archived / Hide Archived
		message: '14px', // ‹error›, ‹success›, Step Programs Not Available, No Step Programs
		'field-label': '14px', // Name, Robot, Carts, Fluid, Lift Mode, Safe Travel Z (mm), Final Home, Chain Grab, Scan Source, Lookahead
		'field-value': '14px', // the boxes and menus
		button: '14px' // Compile, Compiling…
	},
	// Teach ▸ Step Programs ▸ one program
	detail: {
		title: '18px', // ‹name›
		meta: '13px', // ‹robot› · ‹fluid› · ‹carts› Carts · Version ‹version› · Stamp ‹stamp›
		button: '14px', // Save Values, Recompile, Archive, Restore, Back
		chip: '12px', // Unsaved Changes, Checked, ‹n› Errors, Archived, Experimental
		message: '14px', // ‹error›, ‹success›
		'track-heading': '15px', // OT-2, Arm, Safe Stop
		group: '13px', // ‹group›
		'step-label': '14px', // ‹label›
		'step-type': '11px', // ‹type›, ‹id›
		'step-detail': '12px', // ‹detail›, Fill, Skip
		signal: '12px', // Signal ‹name›, Wait For ‹name›, ‹partner›
		'field-label': '12px', // To X, Volume (µL), Seconds …
		'field-value': '13px', // the number boxes
		'step-button': '11px', // Move Up, Move Down, Delete Step, Insert Pause, Insert Note, Insert Delay, Add, Cancel
		check: '13px' // Check, Errors, Warnings, ‹rule›, ‹message›, Ok, Tips, Wax (µL), OT-2 (s), Arm (s)
	}
};

export function stepTextStyle(): string {
	const parts: string[] = [];
	for (const [bubble, sizes] of Object.entries(STEP_TEXT))
		for (const [name, size] of Object.entries(sizes)) parts.push(`--sp-${bubble}-${name}: ${size}`);
	return parts.join('; ');
}
