/**
 * Turn a merged device timeline into the compact, permanent form stored in
 * device_timeline_days (pure; the DB write lives in device-monitor-review.ts).
 */
import type { TimelineEntry } from '$lib/server/device-timeline';

export const TIMELINE_MERGE_VERSION = 2; // 1 = single-origin anchoring (never stored); 2 = per-boot (log-anchor.ts)
export const SNAPSHOT_MAX_ENTRIES = 20_000;

const REDACT_RE = /password|ssid|credential|token/i;
const MAX_EVENT_DATA_CHARS = 1500;

export interface SnapshotEntry {
	t: Date;
	src: 'fw' | 'ev' | 'hook' | 'crash';
	text: string;
	approx?: boolean;
	d?: Record<string, unknown>;
}

function clip(v: unknown, max: number): string {
	const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
	return s.length > max ? `${s.slice(0, max)}… (${s.length} chars)` : s;
}

export function toSnapshotEntries(timeline: TimelineEntry[]): {
	entries: SnapshotEntry[];
	counts: Record<string, number>;
	truncated: boolean;
	firmwareVersions: number[];
} {
	const asc = [...timeline].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
	const counts: Record<string, number> = { fw: 0, ev: 0, hook: 0, crash: 0, approx: 0 };
	const fw = new Set<number>();
	const out: SnapshotEntry[] = [];

	for (const e of asc) {
		const t = new Date(e.timestamp);
		const d = e.data ?? {};
		if (e.source === 'firmware') {
			const msg = String(d.message ?? '');
			if (REDACT_RE.test(msg)) continue; // never keep credential lines
			if (typeof d.firmwareVersion === 'number') fw.add(d.firmwareVersion);
			counts.fw++;
			if (d.approxTime) counts.approx++;
			out.push({
				t,
				src: 'fw',
				text: d.isSessionHeader ? msg.replace('\n', ' ') : msg,
				...(d.approxTime ? { approx: true } : {}),
				d: { ms: d.ms ?? null, boot: d.bootCount ?? null, fw: d.firmwareVersion ?? null, ...(d.isSessionHeader ? { header: true } : {}) }
			});
		} else if (e.source === 'event') {
			counts.ev++;
			out.push({
				t,
				src: 'ev',
				text: `${d.eventType}${d.success === false ? ' FAILED' : ''}`,
				d: { eventType: d.eventType, success: d.success ?? null, errorMessage: d.errorMessage ?? null, data: clip(d.eventData, MAX_EVENT_DATA_CHARS) }
			});
		} else if (e.source === 'webhook') {
			counts.hook++;
			out.push({
				t,
				src: 'hook',
				text: `${d.eventName} ${d.status ?? '?'}${d.processingTimeMs != null ? ` ${d.processingTimeMs}ms` : ''}${d.errorMessage ? ` err="${String(d.errorMessage).slice(0, 200)}"` : ''}`,
				d: {
					eventName: d.eventName,
					status: d.status ?? null,
					processingTimeMs: d.processingTimeMs ?? null,
					errorMessage: d.errorMessage ?? null,
					response: clip(d.response, 600)
				}
			});
		} else {
			counts.crash++;
			out.push({
				t,
				src: 'crash',
				text: `CRASH boot#${d.bootCount} at CP${d.lastCheckpoint} ${d.lastCheckpointName} (${d.crashCategory})`,
				d: { lastCheckpoint: d.lastCheckpoint, lastCheckpointName: d.lastCheckpointName, crashCategory: d.crashCategory, bootCount: d.bootCount, firmwareVersion: d.firmwareVersion, checkpointSequence: d.checkpointSequence ?? [] }
			});
		}
	}

	const truncated = out.length > SNAPSHOT_MAX_ENTRIES;
	return {
		// If a day ever exceeds the cap, keep the newest: the end of a bad day is what gets read.
		entries: truncated ? out.slice(out.length - SNAPSHOT_MAX_ENTRIES) : out,
		counts,
		truncated,
		firmwareVersions: [...fw].sort((a, b) => a - b)
	};
}

/** Tolerant date parse for model output: a bad value becomes undefined, never an Invalid Date. */
export function safeDate(v: unknown): Date | undefined {
	if (v == null || v === '') return undefined;
	const d = new Date(v as any);
	return Number.isFinite(d.getTime()) ? d : undefined;
}
