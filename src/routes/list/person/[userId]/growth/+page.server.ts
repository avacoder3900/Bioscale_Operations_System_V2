/** One person's growth page (hub PRD 14 §5 D2): their own page is editable; a manager can read everyone's. */
import { error, fail, redirect } from '@sveltejs/kit';
import { requirePermission, hasPermission, isAdmin } from '$lib/server/permissions';
import { isListManager } from '$lib/server/list/http';
import { ListError } from '$lib/server/list/service';
import { goalAccess } from '$lib/server/people/goals-logic';
import { GoalsError, addPracticeSprint, findGoalsPerson, loadGoals, loadPracticeSprints, saveGoals } from '$lib/server/people/goals';
import type { Actions, PageServerLoad } from './$types';

async function open(locals: App.Locals, idOrUsername: string) {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'kanban:read');
	const person = await findGoalsPerson(idOrUsername);
	if (!person) error(404, 'Person not found.');
	const access = goalAccess(String(locals.user._id), person._id, isListManager(locals.user));
	if (!access.canRead) error(403, 'Growth pages are private. You can see your own.');
	return { person, access, actor: { _id: String(locals.user._id), username: locals.user.username } };
}

export const load: PageServerLoad = async ({ locals, params }) => {
	const { person, access } = await open(locals, params.userId);
	const [goals, sprints] = await Promise.all([loadGoals(person._id), loadPracticeSprints(person._id)]);
	const canWrite = hasPermission(locals.user, 'kanban:write') || isAdmin(locals.user);
	return JSON.parse(
		JSON.stringify({
			person,
			goals,
			sprints,
			canEdit: access.canEdit,
			canAddSprint: canWrite && (access.canEdit || isListManager(locals.user)),
			isManager: isListManager(locals.user)
		})
	);
};

export const actions: Actions = {
	save: async ({ request, locals, params }) => {
		const { person, access, actor } = await open(locals, params.userId);
		if (!access.canEdit) return fail(403, { error: 'Only the person can change their own growth page.' });
		const form = await request.formData();
		const input = { strengths: String(form.get('strengths') ?? ''), weaknesses: String(form.get('weaknesses') ?? ''), growth: String(form.get('growth') ?? '') };
		try {
			const { changed } = await saveGoals(person._id, input, actor);
			return { message: changed ? 'Saved.' : 'Nothing changed.' };
		} catch (e) {
			if (e instanceof GoalsError) return fail(e.status, { error: e.message });
			throw e;
		}
	},
	sprint: async ({ request, locals, params }) => {
		const { person, access, actor } = await open(locals, params.userId);
		requirePermission(locals.user, 'kanban:write');
		if (!access.canEdit && !isListManager(locals.user)) return fail(403, { error: 'Only the person or a manager can add a practice sprint.' });
		const form = await request.formData();
		try {
			await addPracticeSprint(person._id, { title: form.get('title'), estimateDays: form.get('estimateDays') }, actor);
			return { message: 'Practice sprint added to the list.' };
		} catch (e) {
			if (e instanceof GoalsError) return fail(e.status, { error: e.message });
			if (e instanceof ListError) return fail(e.status, { error: e.message });
			throw e;
		}
	}
};
