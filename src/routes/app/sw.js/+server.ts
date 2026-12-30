/**
 * GET /app/sw.js — the phone app's service worker (hub PRD 19 R6–R8), scope /app/.
 * A route because `static/` is closed to changes. It handles `push` and
 * `notificationclick` and nothing else: no cache, no fetch handler, so it cannot
 * serve a stale page.
 */
import type { RequestHandler } from './$types';

import { SERVICE_WORKER_SOURCE } from '$lib/server/push/sw-source';

export const GET: RequestHandler = async () =>
	new Response(SERVICE_WORKER_SOURCE, {
		headers: {
			'content-type': 'text/javascript; charset=utf-8',
			'cache-control': 'no-cache',
			'x-content-type-options': 'nosniff'
		}
	});
