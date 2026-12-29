import type { Handle, ServerInit } from '@sveltejs/kit';
import { redirect } from '@sveltejs/kit';
import { sequence } from '@sveltejs/kit/hooks';
import * as auth from '$lib/server/auth';
import { applyRoutePolicy } from '$lib/server/route-policy';
import { uploadFile } from '$lib/server/box';
import { env } from '$env/dynamic/private';
import { withArmActor } from '$lib/server/robot-arm-move-log';
import { floorEnabled } from '$lib/server/floor/config';
import { withFloorActor } from '$lib/server/floor/api-write';

const PUBLIC_PATHS = ['/login', '/invite/accept'];

/**
 * The floor server's local database (LOCAL-FIRST-1-C): its mirror and outbox start
 * with the process, only with BIMS_ROLE=floor and FLOOR_MONGODB_URI (never on Vercel).
 */
export const init: ServerInit = () => {
	if (!floorEnabled()) return;
	// FLOOR_ATLAS_WRITES=log|refuse: every Atlas write this process makes is logged or refused (floor only).
	void import('$lib/server/floor/write-guard')
		.then((m) => m.installWriteGuardFromEnv())
		.catch((e) => console.warn('[floor] write guard not installed:', e instanceof Error ? e.message : e));
	// Through runtime-ref: one import of runtime.ts per process, however many first requests race it.
	void import('$lib/server/floor/runtime-ref')
		.then((m) => m.floorRuntimeRef())
		.catch((e) => console.warn('[floor] start failed:', e instanceof Error ? e.message : e));
	// motion.floorHeartbeat every 30 s: off the floor, robotControl 'floor' refuses moves only while it is fresh.
	void import('$lib/server/floor/liveness')
		.then((m) => m.startFloorHeartbeat())
		.catch((e) => console.warn('[floor] heartbeat not started:', e instanceof Error ? e.message : e));
};

const handleAuth: Handle = async ({ event, resolve }) => {
	const sessionToken = event.cookies.get(auth.sessionCookieName);

	if (!sessionToken) {
		event.locals.user = null;
		event.locals.session = null;
	} else {
		// The floor (lab iMac) asks the cloud's session route, never the Session collection (Read-Only
		// Floor, 2026-12-11); a session it saw stays valid while the internet is down (Phase 3, Option B).
		const floor = floorEnabled() ? await (await import('$lib/server/floor/sessions')).floorValidateSession(sessionToken) : null;
		const { session, user } = floor ? (floor as auth.SessionValidationResult) : await auth.validateSessionToken(sessionToken);

		if (session) {
			auth.setSessionTokenCookie(event, sessionToken, session.expiresAt);
		} else if (!floor?.unknown) {
			// A floor that could not reach the cloud keeps the cookie for when it answers again.
			auth.deleteSessionTokenCookie(event);
		}

		event.locals.user = user;
		event.locals.session = session;
	}

	// Hub PRD 15 R5: a signed-out open of the phone app comes back to it after sign-in.
	if (!event.locals.user && (event.url.pathname === '/app' || event.url.pathname.startsWith('/app/'))) {
		throw redirect(302, '/login?next=/app');
	}

	// PERM-03/04: the new permission model (docs/prds/PERM-00). Shadow (log-only)
	// by default; deny-by-default enforcement when PERMISSIONS_ENFORCE=true.
	await applyRoutePolicy({ user: event.locals.user, request: event.request, url: event.url });

	// Protect routes
	const path = event.url.pathname;
	const isPublic = PUBLIC_PATHS.some((p) => path.startsWith(p)) || path === '/';
	const isApi = path.startsWith('/api/');

	if (!isPublic && !isApi && !event.locals.user) {
		throw redirect(302, '/login');
	}

	// PRD 02 R7/R10: after an admin reset (or once the 30-day notice is over) choosing a new
	// password comes before any other page. /account and /logout stay reachable.
	if (!isPublic && !isApi && event.locals.user && event.request.method === 'GET' && path !== '/account' && !path.startsWith('/logout')) {
		const { passwordChangeState } = await import('$lib/server/password-policy');
		if (passwordChangeState(event.locals.user) === 'required') throw redirect(302, '/account#password');
	}

	return resolve(event);
};

/**
 * Intercept raw fetch calls to the uploadCoc form action.
 * SvelteKit form actions return HTML for requests without the x-sveltekit-action
 * header, but the client-side code does a raw fetch expecting JSON.
 * This handler catches those requests and returns plain JSON directly.
 */
const handleFormActionJson: Handle = async ({ event, resolve }) => {
	if (
		event.request.method === 'POST' &&
		event.url.pathname === '/spu/receiving/new' &&
		event.url.searchParams.has('/uploadCoc') &&
		!event.request.headers.get('x-sveltekit-action')
	) {
		if (!event.locals.user) {
			return new Response(JSON.stringify({ error: 'Unauthorized' }), {
				status: 401,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		const formData = await event.request.formData();
		const file = formData.get('cocFile') as File | null;
		const partId = formData.get('partId')?.toString();

		if (!file || !partId) {
			return new Response(JSON.stringify({ error: 'File and part are required' }), {
				status: 400,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		try {
			const buffer = await file.arrayBuffer();
			const ext = file.name.split('.').pop() ?? 'bin';
			const fileName = `coc-${partId}-${Date.now()}.${ext}`;
			const folderId = env.BOX_ROOT_FOLDER_ID ?? '0';

			const uploaded = await uploadFile(folderId, fileName, buffer);
			const cocUrl = `https://app.box.com/files/${uploaded.id}`;

			return new Response(JSON.stringify({ data: [{ success: true, cocUrl }] }), {
				headers: { 'Content-Type': 'application/json' }
			});
		} catch (err) {
			return new Response(
				JSON.stringify({ error: err instanceof Error ? err.message : 'Upload failed' }),
				{ status: 500, headers: { 'Content-Type': 'application/json' } }
			);
		}
	}

	return resolve(event);
};

// The robot arm Movement Log reads who moved the arm, and from which page, from here.
// On the floor the session id rides along too, so log rows go up through the Floor Write API as this user.
const handleArmActor: Handle = async ({ event, resolve }) => {
	const u = event.locals.user;
	const s = event.locals.session;
	const run = () => resolve(event);
	// Floor Write API (2026-12-11): on the floor, writes deep in lib/server call the cloud as this user;
	// sessionId names the acting session on the arm actor too (the id, never the token).
	const inner = floorEnabled() && u && s ? () => withFloorActor({ sessionId: s._id, userId: u._id, username: u.username }, run) : run;
	return withArmActor({ user: u ? { _id: u._id, username: u.username } : null, from: event.url.pathname, sessionId: u ? (s?._id ?? null) : null }, inner);
};

export const handle: Handle = sequence(handleAuth, handleArmActor, handleFormActionJson);
