import type { ParamMatcher } from '@sveltejs/kit';

/** The optional `/test` segment of the ROG session pages: present means test mode. */
export const match: ParamMatcher = (param) => param === 'test';
