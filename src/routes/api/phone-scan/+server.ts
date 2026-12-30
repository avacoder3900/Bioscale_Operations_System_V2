import { json, error } from '@sveltejs/kit';
import { currentListener, pollFromComputer, pushFromPhone, stopListening } from '$lib/server/services/phone-scan';
import type { RequestHandler } from './$types';

/**
 * Phone Scanner relay. Every call is for the logged-in person only: a phone
 * reaches that person's own computer and nobody else's. The scan itself is
 * checked, permissioned and audited by the page that receives it.
 *
 * GET  ?tab=…&path=…&title=…&field=…  computer: report where it listens, take waiting scans
 * GET  ?phone=1                        phone: where is my computer listening
 * POST { code } | { kind: 'refresh' }  phone: send a scan, or ask the computer to reload
 * DELETE ?tab=…                        computer: stopped listening
 */
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	const userId = String(locals.user._id);
	if (url.searchParams.get('phone')) return json({ listener: await currentListener(userId) });
	const tab = url.searchParams.get('tab')?.trim();
	if (!tab) return json({ error: 'tab is required' }, { status: 400 });
	const events = await pollFromComputer(userId, tab.slice(0, 64), {
		path: url.searchParams.get('path'), title: url.searchParams.get('title'), field: url.searchParams.get('field')
	});
	return json({ events });
};

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	const body = await request.json().catch(() => ({}));
	return json(await pushFromPhone(String(locals.user._id), body ?? {}));
};

export const DELETE: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	const tab = url.searchParams.get('tab')?.trim();
	if (tab) await stopListening(String(locals.user._id), tab.slice(0, 64));
	return json({ ok: true });
};
