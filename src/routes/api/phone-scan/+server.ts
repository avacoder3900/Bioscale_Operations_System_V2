import { json, error } from '@sveltejs/kit';
import { cleanTabId, currentListener, pollFromComputer, pushFromPhone, stopListening } from '$lib/server/services/phone-scan';
import type { RequestHandler } from './$types';

/**
 * Phone Scanner relay. Every call is for the logged-in person only: a phone
 * reaches that person's own computer and nobody else's. The scan itself is
 * checked, permissioned and audited by the page that receives it.
 *
 * GET  ?tab=…&path=…&title=…&field=…  computer: report where it listens, take waiting scans
 * GET  ?phone=1[&tab=…]                phone: where is my computer listening (tab: the tab it is paired with)
 * POST { code } | { kind: 'refresh' }  phone: send a scan, or ask the computer to reload
 * POST { kind: 'pair', tab }           phone: it scanned that tab's Pair Phone QR code
 *      any POST may carry `tab`: the scan then goes to that tab only
 * DELETE ?tab=…                        computer: stopped listening
 */
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	const userId = String(locals.user._id);
	if (url.searchParams.get('phone')) {
		const paired = url.searchParams.get('tab');
		// A paired phone is told about its own tab only, never about another one.
		if (paired) return json({ listener: cleanTabId(paired) ? await currentListener(userId, cleanTabId(paired)) : null });
		return json({ listener: await currentListener(userId) });
	}
	const tab = cleanTabId(url.searchParams.get('tab'));
	if (!tab) return json({ error: 'tab is required' }, { status: 400 });
	const events = await pollFromComputer(userId, tab, {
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
	const tab = cleanTabId(url.searchParams.get('tab'));
	if (tab) await stopListening(String(locals.user._id), tab);
	return json({ ok: true });
};
