// Heater Block heat shield, shared by the work instruction, Build SPUs and Cut Heat Shields pages.
// Each SPU uses one 8 in strip of the 3M 427 aluminum foil tape (PT-SPU-108, tracked in inches),
// taken off stock in Build SPUs by Verify Heat Shield on Sub-Assembly 2 "Verify Heat Shield on
// Heater Block". The Cricut cutting steps live in a WI procedure that is no tab of its own: they
// show on the Cut Heat Shields page (and in WI edit mode, so they can still be edited).

export const TAPE_PART_NUMBER = 'PT-SPU-108';
export const TAPE_PER_SPU = 8;
export const CUT_HEAT_SHIELDS_HREF = '/spu/heat-shield';

const HEAT_SHIELD = /heat shield/i;

/** The WI procedure holding the Cricut cutting steps ("Cricut: Heat Shield"). */
export const isCricutSection = (s: any): boolean =>
	s?.type === 'procedure' && HEAT_SHIELD.test(`${s.title ?? ''} ${s.tabLabel ?? ''}`);

/** The step that checks the heater block for its heat shield. */
export const isHeatShieldStep = (step: any): boolean => HEAT_SHIELD.test(step?.title ?? '');

/** The foil tape line on the heat shield step: recorded with Verify Heat Shield. */
export const isHeatShieldTape = (step: any, m: any): boolean =>
	isHeatShieldStep(step) && m?.kind === 'part' && m?.partNumber === TAPE_PART_NUMBER;
