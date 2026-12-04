/**
 * Teach ▸ Step Programs ▸ one program (STEP-PROGRAM-1 §10): the two tracks,
 * value edits (Save Values → editStepValues), structure edits (Move Up / Move
 * Down / Delete Step / Insert Pause / Insert Note / Insert Delay →
 * editStepStructure), Recompile and Archive. Every edit is re-checked by the
 * service; the page shows the new check.
 */
import { error, fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db/connection';
import {
	editStepStructure,
	editStepValues,
	getStepProgram,
	recompileStepProgram,
	setStepProgramArchived,
	type StepProgramDetail
} from '$lib/server/step-program/service';
import { parseStepEdits, parseStructureEdit } from '$lib/components/step-program/forms';
import { NOT_AVAILABLE, isNotImplemented, spFail, spWriter, toJson } from '../step-program-route.server';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	await connectDB();
	let detail: StepProgramDetail | null;
	try {
		detail = await getStepProgram(params.id);
	} catch (err) {
		if (isNotImplemented(err)) return { detail: null, loadError: NOT_AVAILABLE };
		console.error('[step-programs] get', err);
		return { detail: null, loadError: err instanceof Error ? err.message : String(err) };
	}
	if (!detail) error(404, 'Step Program Not Found');
	return { detail: toJson(detail), loadError: null as string | null };
};

export const actions: Actions = {
	saveValues: async (ev) => {
		const { field, user } = await spWriter(ev);
		const parsed = parseStepEdits(field('edits'));
		if (!parsed.ok) return fail(400, { error: parsed.error });
		try {
			await editStepValues(user, ev.params.id, parsed.value);
			return { success: `${parsed.value.length} Value${parsed.value.length === 1 ? '' : 's'} Saved` };
		} catch (err) {
			return spFail(err);
		}
	},

	structure: async (ev) => {
		const { field, user } = await spWriter(ev);
		const parsed = parseStructureEdit(field);
		if (!parsed.ok) return fail(400, { error: parsed.error });
		try {
			await editStepStructure(user, ev.params.id, parsed.value);
			return { success: 'Step Program Changed' };
		} catch (err) {
			return spFail(err);
		}
	},

	recompile: async (ev) => {
		const { user } = await spWriter(ev);
		try {
			await recompileStepProgram(user, ev.params.id);
			return { success: 'Recompiled' };
		} catch (err) {
			return spFail(err);
		}
	},

	archive: async (ev) => {
		const { field, user } = await spWriter(ev);
		const archived = field('archived') !== 'false';
		try {
			await setStepProgramArchived(user, ev.params.id, archived);
		} catch (err) {
			return spFail(err);
		}
		if (archived) redirect(303, '/manufacturing/cart-mfg/robot-arm/teach/step-programs');
		return { success: 'Restored' };
	}
};
