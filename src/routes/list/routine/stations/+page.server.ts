/** Workstations and other rotating routine work: checklist, photo, who may clean it (hub PRD 14 §5 D1). */
import { fail, redirect } from '@sveltejs/kit';
import { hasPermission, requirePermission } from '$lib/server/permissions';
import { ROSTER_EDIT_PERMISSION, RosterError } from '$lib/server/routine/roster';
import { loadStations, previewStations, saveStation, setChemistryBenchStation } from '$lib/server/routine/stations';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const [{ stations, chemistryBenchStation }, preview] = await Promise.all([loadStations(), previewStations()]);
	return JSON.parse(JSON.stringify({ stations, chemistryBenchStation, preview, canEdit: hasPermission(locals.user, ROSTER_EDIT_PERMISSION) }));
};

function actorOf(locals: App.Locals) {
	requirePermission(locals.user, ROSTER_EDIT_PERMISSION);
	return { _id: String(locals.user!._id), username: locals.user!.username };
}

export const actions: Actions = {
	save: async ({ request, locals }) => {
		const actor = actorOf(locals);
		const form = await request.formData();
		const id = String(form.get('id') ?? '');
		try {
			await saveStation(
				id,
				{
					label: String(form.get('label') ?? ''),
					instructions: String(form.get('instructions') ?? ''),
					checklist: String(form.get('checklist') ?? ''),
					photoUrl: String(form.get('photoUrl') ?? ''),
					allowedUsernames: String(form.get('allowedUsernames') ?? ''),
					isActive: form.get('isActive') === 'on'
				},
				actor
			);
			return { saved: id };
		} catch (e) {
			if (e instanceof RosterError) return fail(e.status, { error: e.message, id });
			throw e;
		}
	},
	bench: async ({ request, locals }) => {
		const actor = actorOf(locals);
		const form = await request.formData();
		try {
			await setChemistryBenchStation(String(form.get('station') ?? ''), actor);
			return { saved: 'bench' };
		} catch (e) {
			if (e instanceof RosterError) return fail(e.status, { error: e.message, id: 'bench' });
			throw e;
		}
	}
};
