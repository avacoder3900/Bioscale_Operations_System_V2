// Hub PRD 20 R6, R9: one photo per request, checked by its bytes, cleaned and stored under the session.
import { error, json } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { RogError } from '$lib/server/services/rog';
import { captureDeps, phoneRogCtx } from '$lib/server/receive/deps';
import { storePhonePhoto } from '$lib/server/receive/capture';
import { MAX_UPLOAD_BYTES } from '$lib/receive/photo';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	requirePermission(locals.user, 'inventory:write');
	const ctx = phoneRogCtx();

	const declared = Number(request.headers.get('content-length') ?? 0);
	if (declared > MAX_UPLOAD_BYTES + 64 * 1024) return json({ error: 'The photo is too large' }, { status: 413 });

	const form = await request.formData().catch(() => null);
	const file = form?.get('file');
	const sessionId = form?.get('sessionId')?.toString().trim() ?? '';
	if (!file || typeof file === 'string') return json({ error: 'No photo was sent' }, { status: 400 });

	try {
		const stored = await storePhonePhoto(captureDeps(ctx), sessionId, Buffer.from(await file.arrayBuffer()));
		return json({ photo: stored });
	} catch (err) {
		if (err instanceof RogError) return json({ error: err.message }, { status: 400 });
		console.error('[receive] photo upload failed:', err);
		return json({ error: 'The photo could not be stored. Try again.' }, { status: 502 });
	}
};
