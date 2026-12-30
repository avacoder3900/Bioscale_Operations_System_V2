<script lang="ts">
	import { goto } from '$app/navigation';
	import SonicChart, { type ChartSeries } from '$lib/components/validation/sonic/SonicChart.svelte';
	import MotionTimingCompare from '$lib/components/validation/sonic/MotionTimingCompare.svelte';
	import HoldHumCompare from '$lib/components/validation/sonic/HoldHumCompare.svelte';
	import { sonicColor } from '$lib/components/validation/sonic/palette';
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';

	let { data } = $props();

	const frequencyPanel = new HideToggle('sonic-compare:frequency-hidden', { hiddenByDefault: false });
	const loudnessPanel = new HideToggle('sonic-compare:loudness-hidden', { hiddenByDefault: false });
	const phasesPanel = new HideToggle('sonic-compare:phases-hidden', { hiddenByDefault: false });
	const differencesPanel = new HideToggle('sonic-compare:differences-hidden', { hiddenByDefault: false });
	const similarityPanel = new HideToggle('sonic-compare:similarity-hidden', { hiddenByDefault: false });

	// ── picker ────────────────────────────────────────────────────────────
	// The picker mirrors the URL. Seed it for SSR, then re-seed whenever the load data changes:
	// back/forward navigation reuses this component, so a mount-only seed goes stale.
	const urlPicked = (): Record<string, boolean> => Object.fromEntries(data.ids.map((id: string) => [id, true]));
	let picked = $state<Record<string, boolean>>(urlPicked());
	$effect.pre(() => {
		picked = urlPicked();
	});
	const minPicked = 2;
	const pickedIds = $derived(Object.keys(picked).filter((k) => picked[k]));
	const pickerRows = $derived(data.available);

	/** One row per SPU: its recordings newest first (data.available is already newest first). */
	const spuGroups = $derived.by(() => {
		const m = new Map<string, { udi: string; short: string; recs: typeof pickerRows }>();
		for (const a of pickerRows) {
			const g = m.get(a.spuUdi) ?? { udi: a.spuUdi, short: a.short, recs: [] };
			g.recs.push(a);
			m.set(a.spuUdi, g);
		}
		return [...m.values()].sort((a, b) => a.short.localeCompare(b.short, undefined, { numeric: true }));
	});
	const spuPicked = (g: { recs: { id: string }[] }) => g.recs.some((r) => picked[r.id]);
	/** Ticking an SPU picks its latest recording; unticking drops every recording of it. */
	function toggleSpu(g: { recs: { id: string }[] }) {
		const next = { ...picked };
		if (spuPicked(g)) for (const r of g.recs) delete next[r.id];
		else next[g.recs[0].id] = true;
		picked = next;
	}
	function pickAllSpus() {
		const next = { ...picked };
		for (const g of spuGroups) if (!spuPicked(g)) next[g.recs[0].id] = true;
		picked = next;
	}

	let copied = $state(false);
	async function copyLink() {
		try {
			await navigator.clipboard.writeText(location.href);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			/* clipboard blocked — the address bar has the same link */
		}
	}

	function run() {
		const q = new URLSearchParams();
		q.set('ids', pickedIds.join(','));
		goto(`/validation/sonic/compare?${q.toString()}`);
	}

	// ── result ────────────────────────────────────────────────────────────
	const R = $derived(data.result);
	const color = (i: number) => sonicColor(i);
	const vsIdx = $derived(R ? (R.mode === 'reference' ? R.items.map((_: unknown, i: number) => i).slice(1) : R.items.map((_: unknown, i: number) => i)) : []);
	const againstTitle = $derived(R ? (R.against === 'group median' ? 'Group Median' : R.against) : '');
	const phaseSections = $derived(R ? R.phases.map(([a, b]: [number, number], p: number) => ({ name: `P${p + 1}`, a, b })) : []);

	/** Motion cards compare against the recording the charts align to, when it has motion. */
	const motionAgainstId = $derived(
		data.motionRecordings.find((m: { id: string }) => m.id === R?.items[0]?.id)?.id ?? data.motionRecordings[0]?.id ?? ''
	);

	// ── show / hide + hover focus (charts only; nothing is recomputed) ───
	let hidden = $state<Record<string, boolean>>({});
	let focusId = $state<string | null>(null);
	const shown = (i: number) => !!R && !hidden[R.items[i].id];
	const focusLabel = $derived(R && focusId ? (R.items.find((it: { id: string }) => it.id === focusId)?.label ?? null) : null);
	const setAll = (on: boolean) => {
		hidden = on ? {} : Object.fromEntries((R?.items ?? []).map((it: { id: string }) => [it.id, true]));
	};

	// ── motor pitch findings (pitch is the motor, not the microphone placement) ──
	type Finding = { title: string; text: string };
	const findings = $derived.by((): Finding[] => {
		if (!R) return [];
		const out: Finding[] = [];
		const label = (i: number) => R.items[i].label as string;
		// Families: sorted typical Hz, split on a > 10 % jump.
		const hz = (vsIdx as number[])
			.map((i) => ({ i, hz: R.sim[i]?.medianHz as number | null }))
			.filter((r): r is { i: number; hz: number } => r.hz != null)
			.sort((a, b) => a.hz - b.hz);
		if (hz.length >= 2) {
			const fam: { i: number; hz: number }[][] = [[hz[0]]];
			for (let k = 1; k < hz.length; k++) {
				if (hz[k].hz / hz[k - 1].hz > 1.1) fam.push([]);
				fam[fam.length - 1].push(hz[k]);
			}
			const lo = hz[0];
			const hi = hz[hz.length - 1];
			out.push({
				title: `Motor Pitch ${lo.hz}–${hi.hz} Hz`,
				text: `Lowest ${label(lo.i)} (~${lo.hz} Hz), highest ${label(hi.i)} (~${hi.hz} Hz).`
			});
			if (fam.length > 1 && fam.length < hz.length) {
				const rng = (f: { hz: number }[]) => (f[0].hz === f[f.length - 1].hz ? `~${f[0].hz} Hz` : `~${f[0].hz}–${f[f.length - 1].hz} Hz`);
				out.push({
					title: `${fam.length} Pitch Families`,
					text: `${fam.map((f) => `${rng(f)} (${f.map((r) => label(r.i).replace(/^SPU /, '')).join(', ')})`).join(' · ')}.`
				});
			}
		}
		return out;
	});

	// ── summary sort ─────────────────────────────────────────────────────
	type SortKey = 'label' | 'medianHz' | 'avgAbsPct' | 'matchPct';
	let sortKey = $state<SortKey>('label');
	let sortDir = $state<1 | -1>(1);
	function sortBy(k: SortKey) {
		sortDir = k === sortKey ? (-sortDir as 1 | -1) : k === 'label' ? 1 : -1;
		sortKey = k;
	}
	const summaryOrder = $derived.by(() => {
		if (!R) return [] as number[];
		const val = (i: number): number | string | null => (sortKey === 'label' ? R.items[i].label : R.sim[i][sortKey]);
		return R.items
			.map((_: unknown, i: number) => i)
			.sort((a: number, b: number) => {
				const va = val(a);
				const vb = val(b);
				if (va == null) return 1;
				if (vb == null) return -1;
				if (typeof va === 'string' && typeof vb === 'string') return va.localeCompare(vb, undefined, { numeric: true }) * sortDir;
				return (va > vb ? 1 : va < vb ? -1 : 0) * sortDir;
			});
	});

	const freqSeries = $derived<ChartSeries[]>(
		R ? R.items.flatMap((it: { label: string }, i: number) => (shown(i) ? [{ label: it.label, color: color(i), values: R.series[i].domHz, width: 2 }] : [])) : []
	);
	const loudSeries = $derived<ChartSeries[]>(
		R ? R.items.flatMap((it: { label: string }, i: number) => (shown(i) ? [{ label: it.label, color: color(i), values: R.series[i].levelRel, width: 1.8 }] : [])) : []
	);
	const hzDiffSeries = $derived<ChartSeries[]>(
		R ? vsIdx.filter((i: number) => shown(i)).map((i: number) => ({ label: R.items[i].label, color: color(i), values: R.sim[i].dHz, width: 1.4 })) : []
	);

	// Typical frequency per phase + difference from the group median (or from the first recording when there are two).
	const hzGrid = $derived.by(() => {
		if (!R) return { rows: [] as { v: (number | null)[]; d: (number | null)[] }[], lim: 1 };
		const M: (number | null)[][] = R.phaseHz;
		const base = R.phases.map((_: unknown, p: number) => {
			if (R.mode === 'reference') return M[0][p];
			const v = M.map((r) => r[p]).filter((x): x is number => x != null).sort((a, b) => a - b);
			return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
		});
		const D = M.map((r) => r.map((v, p) => (v == null || base[p] == null ? null : v - base[p]!)));
		const lim = Math.max(30, ...D.flat().filter((x): x is number => x != null).map(Math.abs));
		return { rows: M.map((v, i) => ({ v, d: D[i] })), lim };
	});
	/** Blue shading by size of the difference only: it marks where pitches differ, not which is right. */
	const cellBg = (d: number | null, lim: number) => (d == null ? 'transparent' : `rgba(96,165,250,${Math.min(Math.abs(d) / lim, 1) * 0.6})`);

	/** RFC 4180 cell: quote anything with a comma, quote or newline (labels and file names can). */
	const csv = (v: string | number) => {
		const s = String(v);
		return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
	};

	function downloadCsv() {
		if (!R) return;
		const lines: string[] = [];
		lines.push(['SPU', 'file', 'typical Hz', 'avg frequency difference Hz', 'avg frequency difference %', 'time within 5 % of frequency %'].map(csv).join(','));
		R.items.forEach((it: { label: string; fileName: string | null }, i: number) => {
			const s = R.sim[i];
			const isRef = !vsIdx.includes(i);
			lines.push([it.label, it.fileName ?? '', s.medianHz ?? '', isRef ? '' : (s.avgAbsHz ?? ''), isRef ? '' : (s.avgAbsPct ?? ''), isRef ? '' : (s.matchPct ?? '')].map(csv).join(','));
		});
		lines.push('');
		lines.push(['phase', 'start_s', 'end_s', ...R.items.map((it: { label: string }) => `${it.label} Hz`)].map(csv).join(','));
		R.phases.forEach(([a, b]: [number, number], p: number) => {
			lines.push([`P${p + 1}`, a ?? '', b ?? '', ...R.phaseHz.map((row: (number | null)[]) => row[p] ?? '')].map(csv).join(','));
		});
		const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
		const a = document.createElement('a');
		const href = URL.createObjectURL(blob);
		a.href = href;
		a.download = `sonic-compare-${new Date().toISOString().slice(0, 10)}.csv`;
		document.body.appendChild(a);
		a.click();
		a.remove();
		// Revoking synchronously can cancel the download in Firefox/Safari.
		setTimeout(() => URL.revokeObjectURL(href), 1000);
	}

	const fmt = (v: number | null | undefined, d = 1) => (v == null ? '—' : v.toFixed(d));
</script>

{#snippet th(k: SortKey, name: string, cls = 'px-2')}
	<th class="{cls} cursor-pointer select-none hover:text-[var(--color-tron-text-primary)]" onclick={() => sortBy(k)} aria-sort={sortKey === k ? (sortDir > 0 ? 'ascending' : 'descending') : 'none'}>
		{name}{sortKey === k ? (sortDir > 0 ? ' ▲' : ' ▼') : ''}
	</th>
{/snippet}

{#snippet hideButton(panel: HideToggle)}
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

<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-3">
		<div>
			<h1 class="tron-heading text-2xl font-bold">Sonic Compare</h1>
		</div>
		<a href="/validation/sonic" class="inline-flex items-center text-sm text-[var(--color-tron-cyan)] hover:underline" style="min-height: 44px;">Recordings</a>
	</div>

	<!-- picker -->
	<div class="tron-card space-y-3 p-4">
		<div class="flex flex-wrap items-center gap-3">
			<h2 class="tron-heading text-sm font-semibold uppercase tracking-wide">Recordings To Compare ({pickedIds.length})</h2>
		</div>
		<div class="flex flex-wrap gap-2">
			{#each spuGroups as g (g.udi)}
				<button
					type="button"
					onclick={() => toggleSpu(g)}
					aria-pressed={spuPicked(g)}
					title={`${g.udi} · ${g.recs.length} Recording${g.recs.length === 1 ? '' : 's'}`}
					class="rounded-full border px-3 font-mono text-sm transition-colors hover:border-[var(--color-tron-blue)] hover:bg-[var(--color-tron-blue)]/20 hover:text-[var(--color-tron-blue)] {spuPicked(g)
						? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)]'
						: 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)]'}"
					style="min-height: 40px;"
				>
					{g.short}
				</button>
			{:else}
				<p class="tron-text-muted text-sm">No Analyzed Recordings</p>
			{/each}
		</div>
		{#if spuGroups.length}
			<div class="flex flex-wrap gap-2 text-sm">
				<button type="button" onclick={pickAllSpus} class="rounded border border-[var(--color-tron-border)] px-3" style="min-height: 40px;">Select All SPUs</button>
				<button type="button" onclick={() => (picked = {})} class="rounded border border-[var(--color-tron-border)] px-3" style="min-height: 40px;">Clear Selection</button>
			</div>
		{/if}
		<details class="text-sm">
			<summary class="tron-text-muted cursor-pointer" style="min-height: 32px;">Pick Individual Recordings</summary>
		<div class="mt-2 grid max-h-56 grid-cols-1 gap-1 overflow-y-auto text-sm md:grid-cols-2 lg:grid-cols-3">
			{#each pickerRows as a (a.id)}
				<label class="flex items-center gap-2 rounded px-2 py-1 hover:bg-[var(--color-tron-bg-tertiary)]" style="min-height: 44px;">
					<input type="checkbox" bind:checked={picked[a.id]} class="h-4 w-4" />
					<span class="font-mono font-bold">{a.spuUdi}</span>
					{#if a.lossless === false}<span class="tron-text-muted text-xs">Compressed</span>{/if}
					<span class="tron-text-muted text-xs">{a.at ? new Date(a.at).toLocaleDateString() : ''} · {a.fileName ?? ''}</span>
				</label>
			{:else}
				<p class="tron-text-muted">No Analyzed Recordings</p>
			{/each}
		</div>
		</details>
		<div class="flex flex-wrap items-end gap-3">
			<button type="button" onclick={run} disabled={pickedIds.length < minPicked} class="rounded bg-[var(--color-tron-cyan)] px-4 py-2 text-sm font-semibold text-[var(--color-tron-bg-primary)] disabled:opacity-40" style="min-height: 44px;">
				Generate Comparison ({pickedIds.length})
			</button>
		</div>
	</div>

	{#if data.error}
		<div class="rounded-lg bg-[var(--color-tron-orange)]/10 p-3 text-sm text-[var(--color-tron-orange)]">{data.error}</div>
	{/if}

	{#if R}
		<!-- units: show / hide + hover to highlight -->
		<div class="tron-card space-y-2 p-4 text-sm">
			<div class="flex flex-wrap gap-2">
				{#each R.items as it, i (it.id)}
					<button
						type="button"
						aria-pressed={!hidden[it.id]}
						onclick={() => (hidden = { ...hidden, [it.id]: !hidden[it.id] })}
						onpointerenter={() => (focusId = it.id)}
						onpointerleave={() => (focusId = null)}
						onfocus={() => (focusId = it.id)}
						onblur={() => (focusId = null)}
						title={`${it.assay ?? '?'} · offset ${it.offset >= 0 ? '+' : ''}${it.offset.toFixed(2)} s${it.fileName ? ` · ${it.fileName}` : ''}`}
						class="inline-flex items-center gap-2 rounded-full border border-[var(--color-tron-border)] px-3 font-mono"
						style="min-height: 40px; opacity: {hidden[it.id] ? 0.38 : 1}"
					>
						<span class="inline-block h-3 w-3 rounded-full" style="background: {color(i)}"></span>{it.label}
					</button>
				{/each}
			</div>
			<div class="flex flex-wrap items-center gap-3">
				<button type="button" onclick={() => setAll(true)} class="rounded border border-[var(--color-tron-border)] px-3" style="min-height: 40px;">Show All Units</button>
				<button type="button" onclick={() => setAll(false)} class="rounded border border-[var(--color-tron-border)] px-3" style="min-height: 40px;">Hide All Units</button>
			</div>
			<p class="tron-text-muted text-xs">
				Compared Time Range {R.window[0]}–{R.window[1]} s · Compared Against <b>{againstTitle}</b> · Open Recording:
				{#each R.items as it, i (it.id)}<a href={`/validation/sonic/${it.id}`} class="mr-2 hover:underline" style="color: {color(i)}">{it.label}</a>{/each}
			</p>
			<div class="flex flex-wrap gap-4">
				<button type="button" onclick={downloadCsv} class="text-[var(--color-tron-cyan)] hover:underline" style="min-height: 40px;">Download CSV</button>
				<button type="button" onclick={copyLink} class="text-[var(--color-tron-cyan)] hover:underline" style="min-height: 40px;">{copied ? 'Link Copied' : 'Copy Comparison Link'}</button>
			</div>
		</div>

	{/if}

	{#if data.motionMissing}
		<div class="tron-card p-3 text-sm text-[var(--color-tron-text-secondary)]">{data.motionMissing}</div>
	{/if}

	{#if data.motionRecordings.length >= 2}
		<MotionTimingCompare recordings={data.motionRecordings} againstId={motionAgainstId} />
		<HoldHumCompare recordings={data.motionRecordings} againstId={motionAgainstId} />
	{/if}

	{#if R}
		<!-- motor pitch -->
		{#if findings.length}
			<div class="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4" aria-label="Motor Pitch">
				{#each findings as f (f.title)}
					<div class="tron-card space-y-1 border-l-4 border-l-[var(--color-tron-blue)] p-3">
						<div class="tron-text-primary text-base font-semibold">{f.title}</div>
						<div class="tron-text-muted text-sm">{f.text}</div>
					</div>
				{/each}
			</div>
		{/if}

		<!-- frequency over time -->
		<div class="tron-card space-y-3 p-4">
			<div class="flex flex-wrap items-center gap-3">
				<h2 class="tron-heading text-lg font-semibold">Dominant Frequency Over Time</h2>
				{@render hideButton(frequencyPanel)}
			</div>
			{#if !frequencyPanel.hidden}
			<SonicChart x={R.t} xDomain={R.window} tickS={data.tickS} height={440} yLabel="Frequency (Hz)" xLabel={`Time Aligned To ${R.items[0].label} (s)`} series={freqSeries} shade={R.shade} sections={phaseSections} focus={focusLabel} tooltip fmt={(v) => `${Math.round(v)} Hz`} />
			{/if}
		</div>

		<!-- loudness over time, each recording against its own median -->
		<div class="tron-card space-y-3 p-4">
			<div class="flex flex-wrap items-center gap-3">
				<h2 class="tron-heading text-lg font-semibold">Loudness Over Time</h2>
				{@render hideButton(loudnessPanel)}
			</div>
			{#if !loudnessPanel.hidden}
			<SonicChart x={R.t} xDomain={R.window} tickS={data.tickS} height={440} yLabel="Level Above Own Median (dB)" xLabel={`Time Aligned To ${R.items[0].label} (s)`} series={loudSeries} shade={R.shade} sections={phaseSections} focus={focusLabel} tooltip fmt={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`} />
			{/if}
		</div>

		<!-- typical frequency per phase -->
		{#if R.phases.length}
			<div class="tron-card space-y-3 p-4">
				<div class="flex flex-wrap items-center gap-3">
					<h2 class="tron-heading text-lg font-semibold">Typical Frequency By Phase (Hz)</h2>
					{@render hideButton(phasesPanel)}
				</div>
				{#if !phasesPanel.hidden}
				<div class="overflow-x-auto">
					<table class="w-full text-center text-xs">
						<thead>
							<tr>
								<th class="px-2 py-1 text-left">SPU</th>
								{#each R.phases as [a, b], p (p)}<th class="px-2 py-1">P{p + 1}<br /><span class="tron-text-muted font-normal">{fmt(a, 0)}–{fmt(b, 0)} s</span></th>{/each}
							</tr>
						</thead>
						<tbody>
							{#each hzGrid.rows as row, i (i)}
								<tr class="border-t border-[var(--color-tron-border)]/40" style={focusId && focusId !== R.items[i].id ? 'opacity: 0.5' : ''}>
									<td class="px-2 py-1 text-left font-mono font-bold" style="color: {color(i)}">{R.items[i].label}</td>
									{#each row.v as v, p (p)}
										<td class="px-1 py-1" style="background: {cellBg(row.d[p], hzGrid.lim)}">
											{v == null ? '—' : v.toFixed(0)}<br /><span class="tron-text-muted">({row.d[p] == null ? '—' : `${row.d[p]! >= 0 ? '+' : ''}${row.d[p]!.toFixed(0)}`})</span>
										</td>
									{/each}
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{/if}
			</div>
		{/if}

		<!-- frequency similarity -->
		<div class="tron-card space-y-3 p-4">
			<div class="flex flex-wrap items-center gap-3">
				<h2 class="tron-heading text-lg font-semibold">Similarity Summary</h2>
				{@render hideButton(similarityPanel)}
			</div>
			{#if !similarityPanel.hidden}
			<div class="overflow-x-auto">
				<table class="w-full text-right text-xs">
					<thead>
						<tr class="text-[var(--color-tron-text-secondary)]">
							{@render th('label', 'SPU', 'px-2 py-1 text-left')}{@render th('medianHz', 'Typical Frequency (Hz)')}<th class="px-2">Average Frequency Difference (Hz)</th>{@render th('avgAbsPct', 'Average Frequency Difference (%)')}
							{@render th('matchPct', 'Time Within 5 % Of Frequency (%)')}
						</tr>
					</thead>
					<tbody>
						{#each summaryOrder as i (R.items[i].id)}
							{@const it = R.items[i]}
							{@const s = R.sim[i]}
							{@const isRef = !vsIdx.includes(i)}
							<tr class="border-t border-[var(--color-tron-border)]/40">
								<td class="px-2 py-1 text-left font-mono font-bold" style="color: {color(i)}">{it.label}</td>
								<td class="px-2">{s.medianHz ?? '—'}</td>
								<td class="px-2">{isRef ? 'Reference' : fmt(s.avgAbsHz)}</td>
								<td class="px-2">{isRef ? 'Reference' : fmt(s.avgAbsPct)}</td>
								<td class="px-2">{isRef ? 'Reference' : s.matchPct == null ? '—' : `${s.matchPct}%`}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			{/if}
		</div>

		<!-- frequency difference over time -->
		<div class="tron-card space-y-3 p-4">
			<div class="flex flex-wrap items-center gap-3">
				<h2 class="tron-heading text-lg font-semibold">Frequency Difference From {againstTitle} Over Time</h2>
				{@render hideButton(differencesPanel)}
			</div>
			{#if !differencesPanel.hidden}
			<SonicChart x={R.t} xDomain={R.window} tickS={data.tickS} height={260} yLabel="Difference (Hz)" series={hzDiffSeries} shade={R.shade} focus={focusLabel} tooltip fmt={(v) => `${v > 0 ? '+' : ''}${Math.round(v)} Hz`} />
			{/if}
		</div>
	{/if}
</div>
