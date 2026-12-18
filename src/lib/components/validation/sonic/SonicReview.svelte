<!--
	One SONIC recording by eye and ear (2026-12-16 motion overhaul):
	  - timeline: spectrogram + 50 ms level, zoom/pan, playback cursor, click to place it
	  - the 48 BCODE steps as bands, placed from the motion analysis (measured steps solid,
	    estimated steps hatched), detected motion as a strip
	  - listening: a clip around the clicked moment, and the same moment on other SPUs
	  - motion timing: one row per step group, with this SPU's earlier runs when there are any;
	    groups that could not be heard say why (before or after the recording)
	  - hold hum by pause: the hum while the motor holds still, relative to this recording's
	    mean, per pause (keyed to the group it follows), against this SPU's earlier runs
	Without a motion analysis (recordings analyzed before it) only the picture and listening show.
-->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import type { MotionAnalysis, MotionStep } from '$lib/sonic-motion';
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';
	import SonicCompare, { type CompareRecording } from './SonicCompare.svelte';

	interface Props {
		durationS: number;
		envDb: number[]; // 50 ms level, dBFS
		frameS: number;
		audioSrc: string;
		spectroUrl: string | null;
		/** Top of the spectrogram image, Hz (16 kHz compressed, ≈ 21 kHz lossless). */
		spectroTopHz?: number;
		/** The motion analysis; null on recordings analyzed before it. */
		motion: MotionAnalysis | null;
		/** Medians over this SPU's earlier usable recordings at the current motion version (null when there are none):
		 *  group length by group id, and hold-hum relDb by the group id the pause follows. */
		earlier?: { n: number; byGroup: Record<number, number>; humByPause?: Record<number, number> } | null;
		/** Other usable recordings, for listening to the same moment on other SPUs. */
		compare?: CompareRecording[];
		udi?: string;
		/** The page's Timeline Hide/Show: hides the picture and its controls, keeps the player. */
		timelineHidden?: boolean;
	}
	let { durationS, envDb, frameS, audioSrc, spectroUrl, spectroTopHz = 16_000, motion, earlier = null, compare = [], udi = 'This SPU', timelineHidden = false }: Props = $props();

	const steps = $derived<MotionStep[]>(motion?.steps ?? []);
	const notHeard = $derived(motion ? motion.groups.filter((g) => !g.matched && g.unheard).length : 0);

	// ---- hold hum by pause
	const humPanel = new HideToggle('sonic-review:hold-hum-hidden', { hiddenByDefault: false });
	const timingPanel = new HideToggle('sonic-review:motion-timing-hidden', { hiddenByDefault: false });
	/** Each pause, keyed to the group it follows: the last matched group whose t1 <= the pause start. */
	const humPoints = $derived.by(() => {
		if (!motion) return [];
		const ends = motion.groups
			.filter((g) => g.matched && g.t1 != null)
			.map((g) => ({ id: g.id, label: g.label, t1: g.t1 as number }))
			.sort((a, b) => a.t1 - b.t1);
		return motion.holdHum.map((h, i) => {
			let after: { id: number; label: string } | null = null;
			for (const g of ends) {
				if (g.t1 <= h.t0 + 1e-6) after = g;
				else break;
			}
			const e = after ? earlier?.humByPause?.[after.id] : undefined;
			return { n: i + 1, hum: h, after, earlierDb: typeof e === 'number' && Number.isFinite(e) ? e : null };
		});
	});
	const HW = 1200;
	const HH = 260;
	const hPadL = 56;
	const hPadR = 16;
	const hPadT = 14;
	const hPadB = 42;
	const humChart = $derived.by(() => {
		const pts = humPoints;
		if (!pts.length) return null;
		const vals = pts.flatMap((p) => [p.hum.relDb, ...(p.earlierDb != null ? [p.earlierDb] : [])]).filter(Number.isFinite);
		let lo = Math.min(0, ...vals);
		let hi = Math.max(0, ...vals);
		const pad = Math.max(0.5, (hi - lo) * 0.1);
		lo -= pad;
		hi += pad;
		const span = hi - lo;
		const stepDb = span > 24 ? 5 : span > 10 ? 2 : span > 4 ? 1 : 0.5;
		const yTicks: number[] = [];
		for (let v = Math.ceil(lo / stepDb) * stepDb; v <= hi + 1e-9; v += stepDb) yTicks.push(Math.round(v * 100) / 100);
		const innerHW = HW - hPadL - hPadR;
		const x = (n: number) => hPadL + (pts.length === 1 ? innerHW / 2 : ((n - 1) / (pts.length - 1)) * innerHW);
		const y = (v: number) => hPadT + ((hi - v) / span) * (HH - hPadT - hPadB);
		const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.n).toFixed(1)},${y(p.hum.relDb).toFixed(1)}`).join('');
		// Earlier Runs: break the line where a pause has no earlier median.
		let prior = '';
		let gap = true;
		for (const p of pts) {
			if (p.earlierDb == null) {
				gap = true;
				continue;
			}
			prior += `${gap ? 'M' : 'L'}${x(p.n).toFixed(1)},${y(p.earlierDb).toFixed(1)}`;
			gap = false;
		}
		const every = Math.max(1, Math.ceil(pts.length / 24));
		const xTicks = pts.filter((p) => (p.n - 1) % every === 0).map((p) => p.n);
		return { x, y, line, prior, yTicks, xTicks, hasPrior: pts.some((p) => p.earlierDb != null) };
	});
	const sign = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(1)}`;

	const W = 1200;
	const padL = 40;
	const padR = 12;
	const innerW = W - padL - padR;
	const SPEC_H = 150;
	const WAVE_H = 110;
	const BAND_H = 26;
	const H = SPEC_H + WAVE_H + BAND_H + 26;

	let audio = $state<HTMLAudioElement | null>(null);
	let svg = $state<SVGSVGElement | null>(null);
	let cursor = $state(0);
	let playing = $state(false);

	// View range (zoom/pan).
	let v0 = $state(0);
	let v1 = $state(0);
	$effect(() => {
		if (v1 <= v0 && durationS > 0) {
			v0 = 0;
			v1 = durationS;
		}
	});
	const sx = (t: number) => padL + ((t - v0) / Math.max(1e-6, v1 - v0)) * innerW;
	const tx = (x: number) => v0 + ((x - padL) / innerW) * (v1 - v0);
	const clampT = (t: number) => Math.min(durationS, Math.max(0, t));
	/** x and width of [t0, t1] clipped to the plot. */
	const span = (t0: number, t1: number) => {
		const a = Math.max(sx(t0), padL);
		const b = Math.min(sx(t1), padL + innerW);
		return { a, w: Math.max(0.5, b - a) };
	};
	const inView = (t0: number, t1: number) => t1 > v0 && t0 < v1;
	function zoom(f: number) {
		const len = Math.min(durationS, Math.max(2, (v1 - v0) * f));
		const c = Math.min(Math.max(cursor, v0), v1);
		let a = c - len * ((c - v0) / Math.max(1e-6, v1 - v0));
		a = Math.min(Math.max(0, a), durationS - len);
		v0 = a;
		v1 = a + len;
	}
	function pan(dir: number) {
		const len = v1 - v0;
		const a = Math.min(Math.max(0, v0 + dir * len * 0.5), durationS - len);
		v0 = a;
		v1 = a + len;
	}
	function viewAll() {
		v0 = 0;
		v1 = durationS;
	}
	function viewTest() {
		const w = motion?.window;
		if (!w) return;
		v0 = Math.max(0, w.startS - 3);
		v1 = Math.min(durationS, w.endS + 3);
	}

	// Waveform path: max level per pixel bucket.
	const wave = $derived.by(() => {
		if (!envDb.length) return { path: '', lo: -80, hi: 0 };
		const sorted = [...envDb].filter(Number.isFinite).sort((a, b) => a - b);
		const lo = sorted[Math.floor(sorted.length * 0.05)] ?? -80;
		const hi = sorted[sorted.length - 1] ?? 0;
		const cols = 600;
		const y0 = SPEC_H + WAVE_H;
		let d = `M${padL},${y0}`;
		for (let c = 0; c <= cols; c++) {
			const ta = v0 + ((v1 - v0) * c) / cols;
			const tb = v0 + ((v1 - v0) * (c + 1)) / cols;
			const ia = Math.max(0, Math.floor(ta / frameS));
			const ib = Math.min(envDb.length, Math.max(ia + 1, Math.ceil(tb / frameS)));
			let m = -Infinity;
			for (let i = ia; i < ib; i++) if (envDb[i] > m) m = envDb[i];
			const frac = Number.isFinite(m) ? Math.min(1, Math.max(0, (m - lo) / Math.max(1, hi - lo))) : 0;
			d += `L${(padL + (innerW * c) / cols).toFixed(1)},${(y0 - frac * (WAVE_H - 6)).toFixed(1)}`;
		}
		d += `L${padL + innerW},${y0}Z`;
		return { path: d, lo, hi };
	});

	const kindColor: Record<string, string> = {
		oscillate: 'rgba(250, 204, 21, 0.35)',
		move: 'rgba(56, 189, 248, 0.30)',
		repeat: 'rgba(129, 140, 248, 0.30)',
		delay: 'rgba(148, 163, 184, 0.12)',
		start: 'rgba(148, 163, 184, 0.25)',
		finish: 'rgba(148, 163, 184, 0.25)'
	};
	const colorOf = (kind: string) => kindColor[kind] ?? 'rgba(148,163,184,0.2)';

	const ticks = $derived.by(() => {
		const len = v1 - v0;
		const step = len > 200 ? 30 : len > 80 ? 10 : len > 30 ? 5 : len > 10 ? 1 : 0.5;
		const out: number[] = [];
		for (let t = Math.ceil(v0 / step) * step; t <= v1 + 1e-9; t += step) out.push(Math.round(t * 100) / 100);
		return out;
	});
	const fmt = (t: number) => {
		const m = Math.floor(t / 60);
		const s = t - m * 60;
		return `${m}:${s.toFixed(1).padStart(4, '0')}`;
	};
	const num = (v: number | null | undefined, d: number) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(d));

	// ---- pointer: click places the cursor (and the listen moment)
	function onDown(e: PointerEvent) {
		if (!svg) return;
		const r = svg.getBoundingClientRect();
		const x = ((e.clientX - r.left) / r.width) * W;
		const t = clampT(tx(x));
		seek(t);
		listenAt = Math.round(t * 100) / 100;
	}

	// ---- playback
	let stopAt: number | null = null;
	let raf = 0;
	const cancelFrame = () => {
		if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
	};
	function tick() {
		if (!audio) return;
		cursor = audio.currentTime;
		if (stopAt != null && audio.currentTime >= stopAt) {
			audio.pause();
			stopAt = null;
		}
		if (!audio.paused) raf = requestAnimationFrame(tick);
	}
	function seek(t: number) {
		cursor = t;
		if (audio) audio.currentTime = t;
	}
	async function playRange(a: number, b: number | null) {
		if (!audio) return;
		audio.currentTime = clampT(a);
		cursor = audio.currentTime;
		stopAt = b == null ? null : clampT(b);
		try {
			await audio.play();
		} catch {
			/* the browser may need one user gesture first; the controls still work */
		}
		cancelFrame();
		raf = requestAnimationFrame(tick);
	}
	// onDestroy also runs during server rendering, where there is no animation frame to cancel.
	onDestroy(cancelFrame);

	// ---- listening
	let listenAt = $state<number | null>(null);
	let pre = $state(1);
	let post = $state(1);
	function playClip() {
		if (listenAt == null) return;
		const p = Math.max(0, Number(pre) || 0);
		const q = Math.max(0, Number(post) || 0);
		playRange(listenAt - p, listenAt + q);
	}
	const stepOfCursor = $derived(steps.find((s) => cursor >= s.t0 && cursor < s.t1) ?? null);

	/** Play one step group with a second either side, and bring it into view. */
	function playGroup(t0: number, t1: number) {
		if (t0 < v0 || t1 > v1) {
			const len = Math.min(durationS, Math.max(v1 - v0, t1 - t0 + 6));
			v0 = Math.max(0, Math.min(durationS - len, (t0 + t1) / 2 - len / 2));
			v1 = v0 + len;
		}
		playRange(t0 - 1, t1 + 1);
	}
</script>

<div class="space-y-3">
	<audio bind:this={audio} src={audioSrc} preload="auto" controls class="h-10 w-full" onplay={() => { playing = true; cancelFrame(); raf = requestAnimationFrame(tick); }} onpause={() => { playing = false; cursor = audio?.currentTime ?? cursor; }} onseeked={() => (cursor = audio?.currentTime ?? cursor)}></audio>

	{#if !timelineHidden}
	<div class="flex flex-wrap items-center gap-2 text-xs">
		<button type="button" class="rounded border border-[var(--color-tron-border)] px-3 py-1" style="min-height: 44px;" onclick={() => zoom(0.5)}>Zoom In</button>
		<button type="button" class="rounded border border-[var(--color-tron-border)] px-3 py-1" style="min-height: 44px;" onclick={() => zoom(2)}>Zoom Out</button>
		<button type="button" class="rounded border border-[var(--color-tron-border)] px-3 py-1" style="min-height: 44px;" onclick={() => pan(-1)}>◀</button>
		<button type="button" class="rounded border border-[var(--color-tron-border)] px-3 py-1" style="min-height: 44px;" onclick={() => pan(1)}>▶</button>
		<button type="button" class="rounded border border-[var(--color-tron-border)] px-3 py-1" style="min-height: 44px;" onclick={viewAll}>Zoom To Whole Recording</button>
		{#if motion?.window}
			<button type="button" class="rounded border border-[var(--color-tron-border)] px-3 py-1" style="min-height: 44px;" onclick={viewTest}>Zoom To Test</button>
		{/if}
		<span class="tron-text-muted ml-auto">
			Cursor <b class="font-mono">{fmt(cursor)}</b>
			{#if stepOfCursor}· Step <b>{stepOfCursor.index}</b> {stepOfCursor.label}{/if}
		</span>
	</div>

	<div class="w-full overflow-x-auto">
		<svg
			bind:this={svg}
			viewBox="0 0 {W} {H}"
			class="w-full touch-none select-none rounded bg-[var(--color-tron-bg-tertiary)]"
			style="min-width: 720px"
			role="application"
			aria-label="Recording timeline: click to place the cursor"
			onpointerdown={onDown}
		>
			<defs>
				<pattern id="sonic-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
					<line x1="0" y1="0" x2="0" y2="6" stroke="var(--color-tron-bg-tertiary)" stroke-width="2.5" />
				</pattern>
			</defs>
			<!-- spectrogram (whole recording image, positioned for the current view) -->
			{#if spectroUrl}
				<svg x={padL} y="0" width={innerW} height={SPEC_H} viewBox="0 0 {innerW} {SPEC_H}" preserveAspectRatio="none" overflow="hidden">
					<image href={spectroUrl} x={(-v0 / Math.max(1e-6, v1 - v0)) * innerW} y="0" width={(durationS / Math.max(1e-6, v1 - v0)) * innerW} height={SPEC_H} preserveAspectRatio="none" />
				</svg>
				<text x={padL - 4} y="12" text-anchor="end" font-size="10" fill="var(--color-tron-text-secondary)">{Math.round(spectroTopHz / 1000)}k</text>
				<text x={padL - 4} y={SPEC_H - 2} text-anchor="end" font-size="10" fill="var(--color-tron-text-secondary)">50</text>
			{:else}
				<text x={padL + 8} y={SPEC_H / 2} font-size="12" fill="var(--color-tron-text-secondary)">No Spectrogram</text>
			{/if}
			<!-- waveform -->
			<path d={wave.path} fill="var(--color-tron-cyan)" opacity="0.55" />
			<!-- detected motion -->
			{#each motion?.segments ?? [] as m, i (i)}
				{#if inView(m.t0, m.t1)}
					{@const g = span(m.t0, m.t1)}
					<rect x={g.a} y={SPEC_H + WAVE_H - 5} width={Math.max(1, g.w)} height="4" fill="var(--color-tron-text-secondary)" opacity="0.75"><title>Motion {fmt(m.t0)}–{fmt(m.t1)}</title></rect>
				{/if}
			{/each}
			<!-- step bands: measured solid, estimated lighter and hatched -->
			{#each steps as st (st.index)}
				{#if inView(st.t0, st.t1)}
					{@const g = span(st.t0, st.t1)}
					<g opacity={st.measured ? 1 : 0.6}>
						<rect x={g.a} y={SPEC_H + WAVE_H + 2} width={g.w} height={BAND_H - 4} fill={colorOf(st.kind)} stroke="var(--color-tron-bg-tertiary)" stroke-width="0.6"><title>Step {st.index}: {st.label} ({fmt(st.t0)}–{fmt(st.t1)}) {st.measured ? 'Measured' : 'Estimated'}</title></rect>
						{#if !st.measured}
							<rect x={g.a} y={SPEC_H + WAVE_H + 2} width={g.w} height={BAND_H - 4} fill="url(#sonic-hatch)" pointer-events="none" />
						{/if}
					</g>
					{#if g.w > 14}
						<text x={g.a + g.w / 2} y={SPEC_H + WAVE_H + BAND_H / 2 + 4} text-anchor="middle" font-size="10" fill="var(--color-tron-text-primary)" pointer-events="none">{st.index}</text>
					{/if}
				{/if}
			{/each}
			<!-- listen moment -->
			{#if listenAt != null && listenAt >= v0 && listenAt <= v1}
				<rect x={sx(Math.max(v0, listenAt - (Number(pre) || 0)))} y={SPEC_H} width={Math.max(1, sx(Math.min(v1, listenAt + (Number(post) || 0))) - sx(Math.max(v0, listenAt - (Number(pre) || 0))))} height={WAVE_H} fill="var(--color-tron-orange)" opacity="0.18" />
			{/if}
			<!-- playback cursor -->
			{#if cursor >= v0 && cursor <= v1}
				<line x1={sx(cursor)} x2={sx(cursor)} y1="0" y2={SPEC_H + WAVE_H + BAND_H} stroke="white" stroke-width="1.5" opacity={playing ? 1 : 0.7} />
			{/if}
			<!-- time axis -->
			{#each ticks as t (t)}
				<text x={sx(t)} y={H - 6} text-anchor="middle" font-size="10" fill="var(--color-tron-text-secondary)">{fmt(t)}</text>
			{/each}
		</svg>
	</div>
	{#if motion}
		<div class="flex flex-wrap items-center gap-3 text-xs">
			{#each [['Oscillation', kindColor.oscillate], ['Move', kindColor.move], ['Repeat', kindColor.repeat], ['Wait', 'rgba(148, 163, 184, 0.35)']] as [name, color] (name)}
				<span class="inline-flex items-center gap-1"><span class="inline-block h-3 w-5 rounded-sm" style="background: {color}"></span>{name}</span>
			{/each}
			<span class="inline-flex items-center gap-1"><svg width="20" height="12" class="rounded-sm"><rect width="20" height="12" fill="rgba(148, 163, 184, 0.6)" /></svg>Measured</span>
			<span class="inline-flex items-center gap-1"><svg width="20" height="12" class="rounded-sm" opacity="0.6"><rect width="20" height="12" fill="rgba(148, 163, 184, 0.6)" /><rect width="20" height="12" fill="url(#sonic-hatch)" /></svg>Estimated</span>
			<span class="inline-flex items-center gap-1"><span class="inline-block h-1 w-5 rounded-sm bg-[var(--color-tron-text-secondary)]"></span>Motion</span>
		</div>
	{/if}
	{/if}

	<!-- listening -->
	<div class="tron-card space-y-3 p-4">
		<h3 class="tron-heading font-semibold">Listen</h3>
		<div class="flex flex-wrap items-end gap-3 text-sm">
			<span>Moment <b class="font-mono">{listenAt == null ? '—' : fmt(listenAt)}</b></span>
			<label class="flex flex-col">
				<span class="tron-text-muted text-xs">Before (s)</span>
				<input type="number" step="0.1" min="0" max="30" bind:value={pre} class="tron-input w-24" style="min-height: 44px;" />
			</label>
			<label class="flex flex-col">
				<span class="tron-text-muted text-xs">After (s)</span>
				<input type="number" step="0.1" min="0" max="30" bind:value={post} class="tron-input w-24" style="min-height: 44px;" />
			</label>
			<button type="button" disabled={listenAt == null} class="rounded bg-[var(--color-tron-orange)] px-4 font-semibold text-[var(--color-tron-bg-primary)] disabled:opacity-40" style="min-height: 44px;" onclick={playClip}>Play Clip</button>
		</div>

		{#if listenAt != null && steps.length}
			<SonicCompare moment={listenAt} {steps} {audioSrc} {udi} others={compare} {pre} {post} onBeforePlay={() => audio?.pause()} />
		{/if}
	</div>

	<!-- motion timing -->
	<div class="tron-card space-y-3 p-4">
		<div class="flex flex-wrap items-center gap-3">
			<h3 class="tron-heading font-semibold">Motion Timing</h3>
			<button
				type="button"
				class="rounded border px-4 text-sm font-semibold"
				style="min-height: 44px; min-width: 88px; border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
				aria-expanded={!timingPanel.hidden}
				onclick={() => timingPanel.toggle()}>{timingPanel.hidden ? 'Show' : 'Hide'}</button
			>
			{#if motion && earlier}<span class="tron-text-muted text-xs">Earlier Runs {earlier.n}</span>{/if}
		</div>
		{#if timingPanel.hidden}{:else if !motion}
			<p class="tron-text-muted text-sm">Re-Analyze For Motion Timing</p>
		{:else}
			<p class="tron-text-muted text-xs">
				{motion.matched.groups} Of {motion.matched.of} Steps Confirmed
				{#if notHeard}<span class="ml-3">Not Heard {notHeard}</span>{/if}
			</p>
			<div class="overflow-x-auto">
				<table class="w-full text-right text-xs">
					<thead class="text-[var(--color-tron-text-secondary)]">
						<tr>
							<th class="py-1 text-left">Steps</th>
							<th>Start (s)</th>
							<th>Length (s)</th>
							<th>Expected (s)</th>
							<th>Gap Before (s)</th>
							<th>Expected Gap (s)</th>
							{#if earlier}<th>Earlier Runs (s)</th>{/if}
							<th></th>
						</tr>
					</thead>
					<tbody>
						{#each motion.groups as g (g.id)}
							<tr class="border-t border-[var(--color-tron-border)]/40">
								<td class="py-1 text-left">{g.label}</td>
								{#if !g.matched && g.unheard}
									<td colspan="2" class="tron-text-muted">{g.unheard}</td>
								{:else}
									<td class="font-mono">{g.matched ? num(g.t0, 1) : '—'}</td>
									<td class="font-mono">{g.matched ? num(g.durationS, 2) : '—'}</td>
								{/if}
								<td class="font-mono">{num(g.expectedS, 2)}</td>
								<td class="font-mono">{g.matched ? num(g.gapBeforeS, 2) : g.unheard ? '' : '—'}</td>
								<td class="font-mono">{num(g.expectedGapS, 2)}</td>
								{#if earlier}<td class="font-mono">{num(earlier.byGroup[g.id], 2)}</td>{/if}
								<td>
									{#if g.t0 != null && g.t1 != null}
										{@const a = g.t0}
										{@const b = g.t1}
										<button type="button" title="Play" class="px-3 text-[var(--color-tron-orange)]" style="min-height: 44px;" onclick={() => playGroup(a, b)}>▶</button>
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</div>
	<!-- hold hum by pause -->
	{#if motion}
		<div class="tron-card space-y-3 p-4">
			<div class="flex flex-wrap items-center gap-3">
				<h3 class="tron-heading font-semibold">Hold Hum By Pause</h3>
				<button
					type="button"
					class="rounded border px-4 text-sm font-semibold"
					style="min-height: 44px; min-width: 88px; border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
					aria-expanded={!humPanel.hidden}
					onclick={() => humPanel.toggle()}>{humPanel.hidden ? 'Show' : 'Hide'}</button
				>
				{#if humChart && !humPanel.hidden}
					<span class="ml-auto flex flex-wrap items-center gap-3 text-xs">
						<span class="inline-flex items-center gap-1"><span class="inline-block h-0.5 w-5" style="background: var(--color-tron-cyan)"></span>{udi}</span>
						{#if humChart.hasPrior}
							<span class="inline-flex items-center gap-1"><svg width="20" height="4"><line x1="0" x2="20" y1="2" y2="2" stroke="var(--color-tron-text-secondary)" stroke-width="2" stroke-dasharray="4 3" /></svg>Earlier Runs</span>
						{/if}
					</span>
				{/if}
			</div>
			{#if !humPanel.hidden}
				{#if !humChart}
					<p class="tron-text-muted text-sm">No Pauses Heard</p>
				{:else}
					{@const hc = humChart}
					<div class="w-full overflow-x-auto">
						<svg viewBox="0 0 {HW} {HH}" class="w-full rounded bg-[var(--color-tron-bg-tertiary)]" style="min-width: 640px" role="img" aria-label="Hold Hum By Pause">
							{#each hc.yTicks as v (v)}
								<line x1={hPadL} x2={HW - hPadR} y1={hc.y(v)} y2={hc.y(v)} stroke="var(--color-tron-border)" stroke-width={v === 0 ? 1.2 : 0.6} opacity={v === 0 ? 0.9 : 0.5} />
								<text x={hPadL - 6} y={hc.y(v) + 3} text-anchor="end" font-size="11" fill="var(--color-tron-text-secondary)">{v}</text>
							{/each}
							{#each hc.xTicks as n (n)}
								<text x={hc.x(n)} y={HH - hPadB + 16} text-anchor="middle" font-size="11" fill="var(--color-tron-text-secondary)">{n}</text>
							{/each}
							<text x={hPadL + (HW - hPadL - hPadR) / 2} y={HH - 6} text-anchor="middle" font-size="12" fill="var(--color-tron-text-secondary)">Pause</text>
							<text x="14" y={hPadT + (HH - hPadT - hPadB) / 2} text-anchor="middle" font-size="12" fill="var(--color-tron-text-secondary)" transform="rotate(-90 14 {hPadT + (HH - hPadT - hPadB) / 2})">Relative Level (dB)</text>
							{#if hc.prior}
								<path d={hc.prior} fill="none" stroke="var(--color-tron-text-secondary)" stroke-width="1.5" stroke-dasharray="5 4" />
							{/if}
							<path d={hc.line} fill="none" stroke="var(--color-tron-cyan)" stroke-width="2" />
							{#each humPoints as p (p.n)}
								{#if p.earlierDb != null}
									<circle cx={hc.x(p.n)} cy={hc.y(p.earlierDb)} r="3.5" fill="var(--color-tron-text-secondary)"><title>Pause {p.n}{p.after ? ` After ${p.after.label}` : ''} · Earlier Runs {sign(p.earlierDb)} dB</title></circle>
								{/if}
								<circle cx={hc.x(p.n)} cy={hc.y(p.hum.relDb)} r="4.5" fill="var(--color-tron-cyan)"><title>Pause {p.n}{p.after ? ` After ${p.after.label}` : ''} · {fmt(p.hum.t0)}–{fmt(p.hum.t1)} · {sign(p.hum.relDb)} dB · Level {p.hum.levelDb.toFixed(1)} dB{p.earlierDb != null ? ` · Earlier Runs ${sign(p.earlierDb)} dB` : ''}</title></circle>
							{/each}
						</svg>
					</div>
				{/if}
			{/if}
		</div>
	{/if}
</div>
