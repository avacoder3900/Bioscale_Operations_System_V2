import { redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission } from '$lib/server/permissions';
import { connectDB, ProcessConfiguration } from '$lib/server/db';
import { floorCached, floorCloudDown } from '$lib/server/floor/page-gate';
import type { LayoutServerLoad } from './$types';

export const config = { maxDuration: 60 };

export const load: LayoutServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');

	// LOCAL-FIRST-1-C Phase 3: on the floor the list is kept, so the page still opens with the internet down.
	if (!(await floorCloudDown())) await connectDB();
	let configs: any[] = [];
	try {
		configs = await floorCached('cart-mfg:process-configs', () => ProcessConfiguration.find({}, { _id: 1, processName: 1, processType: 1 }).lean());
	} catch (e) {
		console.error('[MFG LAYOUT] DB error:', e instanceof Error ? e.message : e);
	}

	return {
		user: JSON.parse(JSON.stringify(locals.user)),
		isAdmin: hasPermission(locals.user, 'manufacturing:admin'),
		processConfigs: configs.map((c) => ({
			configId: String(c._id),
			processName: c.processName,
			processType: c.processType
		}))
	};
};
