/** Shared answer shape for the runner's note routes (hub PRD 17 § 5). */
import { json } from '@sveltejs/kit';
import { NoteError } from '$lib/server/hub/session-notes';

export function noteFailure(e: unknown): Response {
	if (e instanceof NoteError) return json({ ok: false, code: e.code, message: e.message, error: e.message }, { status: e.status });
	console.warn('[hub] note route failed:', e instanceof Error ? e.message : e);
	return json({ ok: false, code: 'ERROR', message: 'Could not save the note.', error: 'Could not save the note.' }, { status: 500 });
}
