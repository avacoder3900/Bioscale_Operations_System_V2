<script lang="ts">
	// Motion timing across recordings (2026-12-16): per-group length and gap, and each recording's
	// length difference from the reference. Timing repeats to ~0.1 s on one SPU, so differences are
	// shown as numbers only, never judged.
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';
	import { sonicColor } from './palette';
	import {
		alignGroups,
		fixed,
		hasMotionTiming,
		linePath,
		niceTicks,
		pickReference,
		signed,
		timingSummaries,
		usableRecordings,
		type MotionCompareRecording
	} from '$lib/sonic-motion-compare';

	let { recordings, againstId }: { recordings: MotionCompareRecording[]; againstId: string } = $props();

	const panel = new HideToggle('sonic-compare:motion-timing-hidden', { hiddenByDefault: false });

	const list = $derived(usableRecordings(recordings));
	const enough = $derived(list.filter(hasMotionTiming).length >= 2);
	const colorOf = $derived(new Map((recordings ?? []).map((r, i) => [r?.id, sonicColor(i)])));
	const ref = $derived(pickReference(list, againstId));
	const rows = $derived(ref && enough ? alignGroups(list, ref.id) : []);
	const summaries = $derived(ref && enough ? timingSummaries(list, ref.id) : []);

	// ── chart ──
	const W = 760;
	const H = 260;
	const pad = { left: 60, right: 16, top: 14, bottom: 78 };
	const innerW = W - pad.left - pad.right;
	const innerH = H - pad.top - pad.bottom;

	const chart = $derived.by(() => {
		const n = rows.length;
		const diffs = rows.flatMap((r) => r.cells.map((c) => c.diffS)).filter((d): d is number => d != null);
		const ticks = niceTicks(Math.min(0, ...diffs), Math.max(0, ...diffs), 5);
		const y0 = ticks[0];
		const y1 = ticks[ticks.length - 1];
		const sx = (i: number) => pad.left + (n <= 1 ? innerW / 2 : (i * innerW) / (n - 1));
		const sy = (v: number) => pad.top + innerH - ((v - y0) / (y1 - y0 || 1)) * innerH;
		const every = Math.max(1, Math.ceil(n / 12));
		const series = list
			.map((r, ri) => {
				if (r.id === ref?.id) return null;
				const pts = rows.map((row, i) => {
					const d = row.cells[ri].diffS;
					return d == null ? null : { x: sx(i), y: sy(d), d, label: row.label };
				});
				if (!pts.some(Boolean)) return null;
				return { id: r.id, label: r.label, color: colorOf.get(r.id) ?? sonicColor(ri), pts, d: linePath(pts) };
			})
			.filter((s) => s != null);
		return { ticks, sx, sy, every, series, has: diffs.length > 0 };
	});
</script>

{#snippet hideButton()}
	<button
		type="button"
		onclick={() => panel.toggle()}
		class="rounded border px-4 text-sm font-semibold"
		style="min-height: 44px; min-width: 88px; border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
		aria-expanded={!panel.hidden}
	>
		{panel.hidden ? 'Show' : 'Hide'}
	</button>
{/snippet}

<div class="tron-card space-y-3 p-4">
	<div class="flex flex-wrap items-center gap-3">
		<h2 class="tron-heading text-sm font-semibold uppercase tracking-wide">Motion Timing</h2>
		{@render hideButton()}
	</div>

	{#if !panel.hidden}
		{#if !enough || !ref}
			<p class="tron-text-muted text-sm">Need Two Recordings With Motion Timing</p>
		{:else}
			<!-- summary -->
			<div class="space-y-1 text-sm">
				{#each summaries as s, i (s.recordingId)}
					<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
						<span class="inline-block h-3 w-3 rounded-full" style="background: {colorOf.get(s.recordingId) ?? sonicColor(i)}"></span>
						<span class="font-mono font-semibold">{list[i].label}</span>
						{#if s.recordingId === ref.id}<span class="tron-text-muted text-xs">Reference</span>{/if}
						<span>{s.matched} Of {s.of} Steps Confirmed</span>
						{#if s.recordingId !== ref.id}
							<span class="tron-text-muted">·</span>
							<span>Median Length Difference From {ref.label} <span class="font-mono">{fixed(s.medianAbsDiffS)}</span> s</span>
							<span class="tron-text-muted text-xs">Over {s.shared} Groups</span>
						{/if}
					</div>
				{/each}
			</div>

			<!-- chart -->
			{#if chart.has}
				<svg viewBox="0 0 {W} {H}" width="100%" role="img" aria-label="Length Difference By Group">
					{#each chart.ticks as v (v)}
						<line x1={pad.left} x2={W - pad.right} y1={chart.sy(v)} y2={chart.sy(v)} stroke="var(--color-tron-border)" stroke-dasharray="2,3" opacity="0.5" />
						<text x={pad.left - 6} y={chart.sy(v)} text-anchor="end" dominant-baseline="middle" font-size="11" fill="var(--color-tron-text-secondary)">{v}</text>
					{/each}
					<line x1={pad.left} x2={W - pad.right} y1={chart.sy(0)} y2={chart.sy(0)} stroke={colorOf.get(ref.id) ?? 'var(--color-tron-text-primary)'} stroke-width="1.5" />
					<line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + innerH} stroke="var(--color-tron-text-secondary)" />
					{#each rows as row, i (row.id)}
						{#if i % chart.every === 0}
							<text
								transform="translate({chart.sx(i)} {pad.top + innerH + 10}) rotate(-35)"
								text-anchor="end"
								font-size="10"
								fill="var(--color-tron-text-secondary)"><title>{row.label}</title>{row.label}</text
							>
						{/if}
					{/each}
					<text transform="translate(14 {pad.top + innerH / 2}) rotate(-90)" text-anchor="middle" font-size="12" fill="var(--color-tron-text-secondary)">Difference (s)</text>
					<text x={pad.left + innerW / 2} y={H - 4} text-anchor="middle" font-size="12" fill="var(--color-tron-text-secondary)">Group</text>
					{#each chart.series as s (s.id)}
						<path d={s.d} fill="none" stroke={s.color} stroke-width="1.5" opacity="0.85" />
						{#each s.pts as p, i (i)}
							{#if p}
								<circle cx={p.x} cy={p.y} r="4" fill={s.color}>
									<title>{s.label} · {p.label} · {signed(p.d)} s</title>
								</circle>
							{/if}
						{/each}
					{/each}
				</svg>
			{:else}
				<p class="tron-text-muted text-sm">No Steps Confirmed In Both</p>
			{/if}

			<!-- table -->
			<div class="overflow-x-auto">
				<table class="w-full text-left text-xs">
					<thead class="text-[var(--color-tron-text-secondary)]">
						<tr>
							<th class="py-1" rowspan="2">Group</th>
							<th rowspan="2">Expected (s)</th>
							{#each list as r, ri (r.id)}
								<th colspan={r.id === ref.id ? 2 : 3} class="border-l border-[var(--color-tron-border)]/40 pl-2 font-mono" style="color: {colorOf.get(r.id) ?? sonicColor(ri)}">
									{r.label}
								</th>
							{/each}
						</tr>
						<tr>
							{#each list as r (r.id)}
								<th class="border-l border-[var(--color-tron-border)]/40 pl-2">Length (s)</th>
								<th class="pl-2">Gap Before (s)</th>
								{#if r.id !== ref.id}<th class="pl-2">Difference From {ref.label} (s)</th>{/if}
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each rows as row (row.id)}
							<tr class="border-t border-[var(--color-tron-border)]/40">
								<td class="py-1 whitespace-nowrap">{row.label}</td>
								<td class="font-mono">{fixed(row.expectedS)}</td>
								{#each row.cells as c (c.recordingId)}
									<td class="border-l border-[var(--color-tron-border)]/40 pl-2 font-mono">
										{#if c.lengthS != null}{fixed(c.lengthS)}{:else}<span class="tron-text-muted">{c.unheard ?? '—'}</span>{/if}
									</td>
									<td class="pl-2 font-mono">{fixed(c.gapBeforeS)}</td>
									{#if c.recordingId !== ref.id}<td class="pl-2 font-mono">{signed(c.diffS)}</td>{/if}
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	{/if}
</div>
