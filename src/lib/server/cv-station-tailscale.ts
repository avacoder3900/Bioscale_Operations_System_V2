/**
 * Yellow Tailscale warnings for the CV station pages (Post Mortem Inspect,
 * Reagent Inspect, Capture).
 *
 * Tablets reach a station only over Tailscale. On 2026-12-15 both stations'
 * Tailscale logins expired and the pages only said "WebSocket error". Each
 * Pi's cv-tailscale-watchdog now reports its Tailscale state to BIMS; this
 * turns those reports into short warnings.
 */
import { STALE_THRESHOLD_MS } from './db/models/capture-station.js';

/** Warn this many days before a station's Tailscale login expires. */
export const EXPIRY_WARN_DAYS = 14;
/** The watchdog reports at least every 10 min; older than this = not reporting. */
export const REPORT_STALE_MS = 20 * 60_000;

const DAY_MS = 86_400_000;

export interface StationTailscaleInput {
	name: string;
	lastSeenAt?: Date | string | null;
	tailscale?: {
		state?: string | null;
		online?: boolean | null;
		keyExpiry?: Date | string | null;
		reportedAt?: Date | string | null;
	} | null;
}

export function stationTailscaleWarnings(
	stations: StationTailscaleInput[],
	now: Date = new Date()
): string[] {
	const warnings: string[] = [];
	for (const s of stations) {
		const t = s.tailscale;
		// No watchdog on this station (yet): nothing to say.
		if (!t?.reportedAt) continue;

		const reportAge = now.getTime() - new Date(t.reportedAt).getTime();
		if (reportAge > REPORT_STALE_MS) {
			// A powered-off station already shows as offline in the dropdown.
			// Only warn when the station is up but its watchdog went quiet.
			const agentFresh =
				!!s.lastSeenAt && now.getTime() - new Date(s.lastSeenAt).getTime() <= STALE_THRESHOLD_MS;
			if (agentFresh) warnings.push(`⚠ ${s.name} Tailscale Watchdog Not Reporting`);
			continue;
		}

		if (t.state === 'NeedsLogin' || t.state === 'NeedsMachineAuth') {
			warnings.push(`⚠ ${s.name} Is Logged Out Of Tailscale`);
			continue;
		}
		if (t.state !== 'Running' || !t.online) {
			warnings.push(`⚠ ${s.name} Is Off Tailscale`);
			continue;
		}

		if (t.keyExpiry) {
			const leftMs = new Date(t.keyExpiry).getTime() - now.getTime();
			const days = Math.ceil(leftMs / DAY_MS);
			if (days <= EXPIRY_WARN_DAYS) {
				warnings.push(
					days <= 0
						? `⚠ ${s.name} Tailscale Login Expires Today`
						: `⚠ ${s.name} Tailscale Login Expires In ${days} ${days === 1 ? 'Day' : 'Days'}`
				);
			}
		}
	}
	return warnings;
}
