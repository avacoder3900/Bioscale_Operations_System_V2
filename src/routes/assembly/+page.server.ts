import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

// The SPU Assembly tab is retired (2026-12-03): UDI allocation and Start New
// Build live in SPU → SPU Assembly WI → Build SPUs. Historical sessions stay
// reachable at /assembly/[sessionId] and /assembly/complete.
export const load: PageServerLoad = async () => {
	redirect(301, '/spu/assembly-wi/build');
};
