<script lang="ts">
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import SonicChart, { type ChartMarker } from '$lib/components/validation/sonic/SonicChart.svelte';
	import SonicReview from '$lib/components/validation/sonic/SonicReview.svelte';
	import RecordingNav from '$lib/components/validation/sonic/RecordingNav.svelte';

	let { data } = $props();
	const S = $derived(data.session);
	const C = $derived(data.charts);
	const R = $derived(data.review);
	const M = $derived(R.motion);
	let msg = $state<string | null>(null);
	let err = $state<string | null>(null);
	let working = $state(false);
	let unusableReason = $state('');

	// Moving to another recording reuses this page: clear the last one's messages.
	let shownId = '';
	$effect(() => {
		if (S.id !== shownId) {
			shownId = S.id;
			msg = null;
			err = null;
		}
	});

	/** Run one action on the recordings page (/validation/sonic) and refresh. */
	async function act(name: 'analyze' | 'markUnusable', fields: Record<string, string>, ok: string) {
		working = true;
		err = null;
		msg = null;
		try {
			const fd = new FormData();
			for (const [k, v] of Object.entries(fields)) fd.set(k, v);
			const res = await fetch(`/validation/sonic?/${name}`, { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const r = deserialize(await res.text());
			if (r.type === 'success') msg = ok;
			else if (r.type === 'failure') err = (r.data as { error?: string } | undefined)?.error ?? `${name} failed`;
			else err = `${name} failed${res.status ? ` (HTTP ${res.status})` : ''}`;
		} catch (e) {
			err = `${name} failed: ${e instanceof Error ? e.message : String(e)}`;
		} finally {
			working = false;
			await invalidateAll();
		}
	}

	/** Detected motion shaded on the loudness chart. */
	const motionShade = $derived<[number, number][]>(M ? M.segments.map((g) => [g.t0, g.t1]) : []);
	const toneMarkers = $derived<ChartMarker[]>(
		C ? C.summary.tones.map(([hz, v]: [number, number]) => ({ x: hz, v, side: 1 as const, color: 'var(--color-tron-orange)', text: `${hz} Hz` })) : []
	);
	/** Spectrum x-range: 50 Hz to the last plotted point (the chart falls back to the data if empty). */
	const psdDomain = $derived<[number, number] | undefined>(C && C.psdX.length > 1 ? [50, C.psdX[C.psdX.length - 1]] : undefined);
	const timelinePanel = new HideToggle('sonic-review:timeline-hidden', { hiddenByDefault: false });
	const loudnessPanel = new HideToggle('sonic-review:loudness-hidden', { hiddenByDefault: false });
	const spectrumPanel = new HideToggle('sonic-review:spectrum-hidden', { hiddenByDefault: false });
	const fmt = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(d));
</script>

{#snippet hideButton(panel: HideToggle)}
	<button
		type="button"
		class="rounded border px-4 text-sm font-semibold"
		style="min-height: 44px; min-width: 88px; border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
		aria-expanded={!panel.hidden}
		onclick={() => panel.toggle()}>{panel.hidden ? 'Show' : 'Hide'}</button
	>
{/snippet}

<div class="space-y-6">
	<RecordingNav items={data.nav} currentId={S.id} />

	<div class="flex flex-wrap items-start justify-between gap-3">
		<div>
			<h1 class="tron-heading text-2xl font-bold">
				Sonic Fingerprint — <a href={S.spuId ? `/spu/${S.spuId}` : '#'} class="font-mono text-[var(--color-tron-cyan)] hover:underline">{S.spuUdi}</a>
			</h1>
			<p class="tron-text-muted mt-1 text-sm">
				{S.fileName ?? '—'} · {S.at ? new Date(S.at).toLocaleString() : '—'} · {S.recordedBy ?? '—'}
				{#if S.notes}· {S.notes}{/if}
			</p>
			<p class="tron-text-muted mt-1 text-sm">
				Microphone: {S.analysis?.microphone ? `${S.analysis.microphone.model} ${S.analysis.microphone.serial}${S.analysis.microphone.calibrated ? ", Calibrated With Manufacturer's File" : ''}` : 'Phone, Not Calibrated'}
			</p>
		</div>
		<div class="flex flex-wrap gap-3 text-sm">
			<a href="/validation/sonic" class="inline-flex items-center text-[var(--color-tron-cyan)] hover:underline" style="min-height: 44px;">All Recordings</a>
			{#if C}<a href={`/validation/sonic/compare?ids=${S.id}`} class="inline-flex items-center text-[var(--color-tron-cyan)] hover:underline" style="min-height: 44px;">Compare</a>{/if}
		</div>
	</div>

	{#if err}<div class="rounded-lg bg-[var(--color-tron-red)]/10 p-3 text-sm text-[var(--color-tron-red)]">{err}</div>{/if}
	{#if msg}<div class="rounded-lg bg-[var(--color-tron-cyan)]/10 p-3 text-sm text-[var(--color-tron-cyan)]">{msg}</div>{/if}

	<div class="tron-card space-y-3 p-4">
		<div class="flex flex-wrap items-center gap-3">
			<h2 class="tron-heading text-lg font-semibold">Recording Check</h2>
			<span class="ml-auto flex flex-wrap items-center gap-2 text-sm">
				<button type="button" disabled={working} onclick={() => act('analyze', { sessionId: S.id }, 'Re-analyzed.')} class="rounded border border-[var(--color-tron-cyan)] px-3 py-2 text-[var(--color-tron-cyan)] disabled:opacity-40" style="min-height: 44px;">Re-Analyze</button>
				<input type="text" bind:value={unusableReason} placeholder="Reason" class="tron-input w-56" style="min-height: 44px;" />
				<button type="button" disabled={working || !unusableReason.trim()} onclick={() => act('markUnusable', { sessionId: S.id, reason: unusableReason }, 'Marked unusable — re-record this unit.')} class="rounded border border-[var(--color-tron-red)] px-3 py-2 text-[var(--color-tron-red)] disabled:opacity-40" style="min-height: 44px;">Mark Unusable</button>
			</span>
		</div>
		<div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
			{#if C}
				<span>Duration <b>{fmt(C.durationS)} s</b></span>
				<span>RMS <b>{fmt(C.summary.rmsDb)} dBFS</b></span>
				<span>Peak <b>{fmt(C.summary.peakDbfs)} dBFS</b></span>
				<span>Noise Floor <b>{fmt(C.summary.noiseFloorDb)} dBFS</b></span>
				<span>Tones <b>{C.summary.tones.map((t: [number, number]) => t[0]).join(', ')} Hz</b></span>
			{:else if S.analysis?.error}
				<span class="text-[var(--color-tron-red)]">Analysis failed: {S.analysis.error}</span>
			{:else}
				<span class="tron-text-muted">Not Analyzed</span>
			{/if}
			{#if M}
				<span>Clipped Samples <b>{M.check.clippedSamples}</b></span>
				<span>Motion Above Room <b>{fmt(M.check.motionOverRoomDb)} dB</b></span>
			{/if}
			{#if C?.lossless != null}
				<span class="tron-text-muted rounded border border-[var(--color-tron-border)] px-2 py-0.5 text-xs">{C.lossless ? 'Lossless' : 'Compressed'} · {Math.round((C.maxHz ?? 16_000) / 1000)} kHz</span>
			{/if}
		</div>
		{#if M?.check.problems.length}
			<div class="flex flex-wrap gap-2">
				{#each M.check.problems as problem (problem)}
					<span class="rounded border border-[var(--color-tron-orange)] px-2 py-0.5 text-xs text-[var(--color-tron-orange)]">{problem}</span>
				{/each}
			</div>
		{/if}
		{#if R.review?.status === 'unusable'}
			<p class="text-xs text-[var(--color-tron-red)]">Marked unusable by {R.review.by}{R.review.reason ? `: ${R.review.reason}` : ''}.</p>
		{/if}
	</div>

	<div class="tron-card space-y-3 p-4">
		<div class="flex flex-wrap items-center gap-3">
			<h2 class="tron-heading text-lg font-semibold">Timeline</h2>
			{@render hideButton(timelinePanel)}
		</div>
		{#if R.durationS > 0}
			{#key S.id}
				<SonicReview
					durationS={R.durationS}
					envDb={R.envDb}
					frameS={R.frameS}
					audioSrc={R.audioSrc}
					spectroUrl={R.spectroUrl}
					spectroTopHz={R.spectroTopHz}
					motion={M}
					earlier={R.earlier}
					compare={data.compare}
					udi={S.spuUdi}
					timelineHidden={timelinePanel.hidden}
				/>
			{/key}
		{:else}
			<p class="tron-text-muted text-sm">Not Analyzed</p>
		{/if}
	</div>

	{#if C}
		<div class="tron-card space-y-3 p-4">
			<div class="flex flex-wrap items-center gap-3">
				<h2 class="tron-heading text-lg font-semibold">Loudness Over Time</h2>
				{@render hideButton(loudnessPanel)}
			</div>
			{#if !loudnessPanel.hidden}<SonicChart x={C.envT} xDomain={[0, C.durationS]} tickS={data.tickS} height={320} yLabel="dBFS" xLabel="Time (s)" shade={motionShade} series={[{ label: S.spuUdi, color: 'var(--color-tron-cyan)', values: C.envDb, width: 1 }]} legend={false} />{/if}
		</div>
		<div class="tron-card space-y-3 p-4">
			<div class="flex flex-wrap items-center gap-3">
				<h2 class="tron-heading text-lg font-semibold">Average Spectrum</h2>
				{@render hideButton(spectrumPanel)}
			</div>
			{#if !spectrumPanel.hidden}<SonicChart x={C.psdX} xLog xDomain={psdDomain} height={320} yLabel="dB/Hz" xLabel="Frequency (Hz)" markers={toneMarkers} series={[{ label: S.spuUdi, color: 'var(--color-tron-cyan)', values: C.psdY, width: 1.2 }]} legend={false} />{/if}
		</div>
	{/if}
</div>
