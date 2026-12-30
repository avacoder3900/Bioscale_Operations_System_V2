/**
 * Floor-first routes to a Robot Arm Set's Pi (docs/agent/ROBOT-ARM-SETS-DESIGN.md, Step 9).
 *
 * The floor server is a BIMS on the floor network (the lab Mac, LOCAL-FIRST-1-C).
 * It can reach each Pi directly at the Set's `armPi.lanUrl`, so it tries that
 * first, then the tunnel, then the Funnel. Vercel cannot reach the LAN and keeps
 * today's order.
 *
 * Off unless `BIMS_ROLE=floor` is set in this instance's env, and never on
 * Vercel (`VERCEL` set), so Vercel and dev behave exactly as before.
 *
 * A dead LAN route must fail fast. Before a LAN request, a TCP connect to the
 * Pi's port is tried with a short timeout. Nothing is sent on that probe, so a
 * failed probe is safe for every method, motion included. A failed probe or
 * a LAN request that fails takes the LAN route out for LAN_DOWN_MS; a good
 * probe is trusted for LAN_UP_MS.
 */
import { connect } from 'node:net';
import { env } from '$env/dynamic/private';

/** How long the TCP connect to the Pi's LAN address may take before the LAN route is skipped. */
export const LAN_CONNECT_TIMEOUT_MS = 800;
/** A LAN route that failed is not tried again for this long. */
export const LAN_DOWN_MS = 30_000;
/** A LAN route that answered a probe is not probed again for this long. */
export const LAN_UP_MS = 10_000;

/** True when this BIMS is the floor server: `BIMS_ROLE=floor`, and never on Vercel. */
export function isFloorServer(e: Record<string, string | undefined> = env): boolean {
	if (e.VERCEL) return false;
	return (e.BIMS_ROLE ?? '').trim().toLowerCase() === 'floor';
}

/** A usable http(s) origin from a stored lanUrl, without a trailing slash; null for anything else. */
export function lanOrigin(url: string | null | undefined): string | null {
	const raw = url?.trim();
	if (!raw) return null;
	try {
		const u = new URL(raw);
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
		return u.origin;
	} catch {
		return null;
	}
}

/** The Set's LAN origin when this BIMS is the floor server; null otherwise (Vercel, dev, no lanUrl). */
export function floorLanUrl(lanUrl: string | null | undefined, e: Record<string, string | undefined> = env): string | null {
	return isFloorServer(e) ? lanOrigin(lanUrl) : null;
}

/** Opens a TCP connection to the origin's host and port and closes it at once. Resolves true when it connects in time. */
function tcpConnectProbe(origin: string, timeoutMs: number): Promise<boolean> {
	const u = new URL(origin);
	const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
	return new Promise((resolve) => {
		const socket = connect({ host: u.hostname, port });
		let done = false;
		const finish = (ok: boolean) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(ok);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		socket.once('connect', () => finish(true));
		socket.once('error', () => finish(false));
	});
}

/** The probe in use; tests replace `connect`. */
export const lanProbe = { connect: tcpConnectProbe };

const lanHealth = new Map<string, { up: boolean; until: number }>();

/** Forget every LAN route's health (tests). */
export function clearLanHealth(): void {
	lanHealth.clear();
}

/** Takes a LAN route out for LAN_DOWN_MS after it failed. */
export function markLanDown(origin: string): void {
	lanHealth.set(origin, { up: false, until: Date.now() + LAN_DOWN_MS });
}

/** Whether the LAN route is worth trying now: from the remembered health, else a fresh TCP probe. Never throws. */
export async function lanReachable(origin: string): Promise<boolean> {
	const known = lanHealth.get(origin);
	if (known && Date.now() < known.until) return known.up;
	let up = false;
	try {
		up = await lanProbe.connect(origin, LAN_CONNECT_TIMEOUT_MS);
	} catch {
		up = false;
	}
	lanHealth.set(origin, { up, until: Date.now() + (up ? LAN_UP_MS : LAN_DOWN_MS) });
	return up;
}
