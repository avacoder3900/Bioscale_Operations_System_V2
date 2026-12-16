<script lang="ts">
	// Hold hum by pause across recordings (2026-12-16). Only relDb is compared (each pause relative to
	// its own recording's mean): absolute level follows microphone placement. Pauses line up by the
	// group they follow, so timing shifts do not misalign them. Numbers only, never judged.
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';
	import { sonicColor } from './palette';
	import {
		alignHoldHum,
		fixed,
		holdHumByPause,
		linePath,
		niceTicks,
		patternMatches,
		pickReference,
		signed,
		usableRecordings,
		type MotionCompareRecording
	} from '$lib/sonic-motion-compare';

	let { recordings, againstId }: { recordings: MotionCompareRecording[]; againstId: string } = $props();

	const panel = new HideToggle('sonic-compare:hold-hum-hidden', { hiddenByDefault: false });

	const list = $derived(usableRecordings(recordings));
	const enough = $derived(list.filter((r) => holdHumByPause(r.motion).size > 0).length >= 2);
	const colorOf = $derived(new Map((recordings ?? []).map((r, i) => [r?.id, sonicColor(i)])));
	const ref = $derived(pickReference(list, againstId));
	const rows = $derived(ref && enough ? alignHoldHum(list, ref.id) : []);
	const matches = $derived(ref && enough ? patternMatches(list, ref.id) : []);

	// ── chart ──
	const W = 760;
	const H = 260;
	const pad = { left: 60, right: 16, top: 14, bottom: 78 };
	const innerW = W - pad.left - pad.right;
	const innerH = H - pad.top - pad.bottom;

	const chart = $derived.by(() => {
		const n = rows.length;
		const vals = rows.flatMap((r) => r.cells.map((c) => c.relDb)).filter((v): v is number => v != null);
		const ticks = niceTicks(Math.min(0, ...vals), Math.max(0, ...vals), 5);
		const y0 = ticks[0];
		const y1 = ticks[ticks.length - 1];
		const sx = (i: number) => pad.left + (n <= 1 ? innerW / 2 : (i * innerW) / (n - 1));
		const sy = (v: number) => pad.top + innerH - ((v - y0) / (y1 - y0 || 1)) * innerH;
		const every = Math.max(1, Math.ceil(n / 12));
		const series = list
			.map((r, ri) => {
				const pts = rows.map((row, i) => {
					const v = row.cells[ri].relDb;
					return v == null ? null : { x: sx(i), y: sy(v), v, label: row.label };
				});
				if (!pts.some(Boolean)) return null;
				return { id: r.id, label: r.label, isRef: r.id === ref?.id, color: colorOf.get(r.id) ?? sonicColor(ri), pts, d: linePath(pts) };
			})
			.filter((s) => s != null);
		return { ticks, sx, sy, every, series };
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
		<h2 class="tron-heading text-sm font-semibold uppercase tracking-wide">Hold Hum By Pause</h2>
		{@render hideButton()}
	</div>

	{#if !panel.hidden}
		{#if !enough || !ref}
			<p class="tron-text-muted text-sm">Need Two Recordings With Hold Hum</p>
		{:else}
			<!-- summary -->
			<div class="space-y-1 text-sm">
				{#each matches as m, i (m.recordingId)}
					<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
						<span class="inline-block h-3 w-3 rounded-full" style="background: {colorOf.get(m.recordingId) ?? sonicColor(i)}"></span>
						<span class="font-mono font-semibold">{list[i].label}</span>
						{#if m.recordingId === ref.id}
							<span class="tron-text-muted text-xs">Reference</span>
						{:else}
							<span>Pattern Match With {ref.label} <span class="font-mono">{fixed(m.r)}</span></span>
							<span class="tron-text-muted text-xs">Over {m.shared} Pauses</span>
						{/if}
					</div>
				{/each}
			</div>

			<!-- chart -->
			<svg viewBox="0 0 {W} {H}" width="100%" role="img" aria-label="Relative Level By Pause">
				{#each chart.ticks as v (v)}
					<line x1={pad.left} x2={W - pad.right} y1={chart.sy(v)} y2={chart.sy(v)} stroke="var(--color-tron-border)" stroke-dasharray="2,3" opacity={v === 0 ? 0.9 : 0.5} />
					<text x={pad.left - 6} y={chart.sy(v)} text-anchor="end" dominant-baseline="middle" font-size="11" fill="var(--color-tron-text-secondary)">{v}</text>
				{/each}
				<line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + innerH} stroke="var(--color-tron-text-secondary)" />
				{#each rows as row, i (row.afterGroupId)}
					{#if i % chart.every === 0}
						<text
							transform="translate({chart.sx(i)} {pad.top + innerH + 10}) rotate(-35)"
							text-anchor="end"
							font-size="10"
							fill="var(--color-tron-text-secondary)"><title>{row.label}</title>{row.label}</text
						>
					{/if}
				{/each}
				<text transform="translate(14 {pad.top + innerH / 2}) rotate(-90)" text-anchor="middle" font-size="12" fill="var(--color-tron-text-secondary)">Relative Level (dB)</text>
				<text x={pad.left + innerW / 2} y={H - 4} text-anchor="middle" font-size="12" fill="var(--color-tron-text-secondary)">Pause</text>
				{#each chart.series as s (s.id)}
					<path d={s.d} fill="none" stroke={s.color} stroke-width={s.isRef ? 2.5 : 1.5} opacity="0.85" />
					{#each s.pts as p, i (i)}
						{#if p}
							<circle cx={p.x} cy={p.y} r="4" fill={s.color}>
								<title>{s.label} · {p.label} · {signed(p.v, 1)} dB</title>
							</circle>
						{/if}
					{/each}
				{/each}
			</svg>

			<!-- table -->
			<div class="overflow-x-auto">
				<table class="w-full text-left text-xs">
					<thead class="text-[var(--color-tron-text-secondary)]">
						<tr>
							<th class="py-1" rowspan="2">Pause</th>
							{#each list as r, ri (r.id)}
								<th colspan={r.id === ref.id ? 1 : 2} class="border-l border-[var(--color-tron-border)]/40 pl-2 font-mono" style="color: {colorOf.get(r.id) ?? sonicColor(ri)}">
									{r.label}
								</th>
							{/each}
						</tr>
						<tr>
							{#each list as r (r.id)}
								<th class="border-l border-[var(--color-tron-border)]/40 pl-2">Relative Level (dB)</th>
								{#if r.id !== ref.id}<th class="pl-2">Difference From {ref.label} (dB)</th>{/if}
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each rows as row (row.afterGroupId)}
							<tr class="border-t border-[var(--color-tron-border)]/40">
								<td class="py-1 whitespace-nowrap">{row.label}</td>
								{#each row.cells as c (c.recordingId)}
									<td class="border-l border-[var(--color-tron-border)]/40 pl-2 font-mono">{signed(c.relDb, 1)}</td>
									{#if c.recordingId !== ref.id}<td class="pl-2 font-mono">{signed(c.diffDb, 1)}</td>{/if}
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	{/if}
</div>
