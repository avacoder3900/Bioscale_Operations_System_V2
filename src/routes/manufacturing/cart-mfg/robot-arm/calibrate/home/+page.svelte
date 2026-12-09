<script lang="ts">
	/**
	 * Calibrate → Home (2026-12-04): the one shared Home, servos 1–5.
	 * The Teach pose editor's controls per servo (2026-12-04: no drag slider):
	 * direction words, −50 −10 −1 [box] +1 +10 +50 inside JOINT_LIMITS, and a
	 * gauge that cannot be dragged. Read Arm Position fills them from the
	 * follower, Save stores them in BIMS. Nothing moves the arm here; Return
	 * Home (the arm card) drives to the saved value.
	 */
	import { enhance } from '$app/forms';
	import { JOINT_LABELS, JOINT_LIMITS, clampToJointLimits } from '$lib/robot-arm/animation';
	import type { SharedHome } from '$lib/server/robot-arm-home';

	let { data, form } = $props();

	const SIDS = [1, 2, 3, 4, 5];

	const home = $derived(((form as any)?.home ?? data.home) as SharedHome);
	const cameras = $derived((data.cameras ?? []) as { cameraName: string; capturedAt: string | null; current: boolean; off: number[] }[]);

	let values = $state<number[]>([2048, 2048, 2048, 2048, 2048]);
	let busy = $state<'save' | 'read' | null>(null);

	// Start from the stored Home, again after every Save, and from the arm after Read Arm Position.
	$effect(() => {
		const read = (form as any)?.readPositions as number[] | undefined;
		if (read?.length === SIDS.length) values = [...read];
		else if (home.positions) values = [...home.positions];
	});

	const dirty = $derived(!home.positions || values.some((v, i) => v !== home.positions![i]));

	function setValue(i: number, raw: number) {
		if (!Number.isFinite(raw)) return;
		values[i] = clampToJointLimits(i, values[i], raw);
	}

	function gauge(v: number, i: number): number {
		const { min, max } = JOINT_LIMITS[i];
		return max > min ? Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100)) : 50;
	}

	const nudge = 'h-9 w-12 rounded border font-mono text-xs disabled:opacity-30';
	const nudgeStyle = 'border-color: var(--color-tron-border); color: var(--color-tron-text-secondary);';

	function when(iso: string | null) {
		return iso ? new Date(iso).toLocaleString() : '';
	}
</script>

<div class="space-y-3">
	{#if (form as any)?.error}
		<div class="rounded border border-red-500/40 bg-red-900/10 p-3 text-sm text-red-300">{(form as any).error}</div>
	{/if}
	{#if (form as any)?.success}
		<div class="rounded border border-green-500/40 bg-green-900/10 p-3 text-sm text-green-300">{(form as any).success}</div>
	{/if}

	<section class="rounded border p-3 sm:p-4" style="border-color: var(--color-tron-border); background: var(--color-tron-surface);">
		<div class="mb-3 flex flex-wrap items-start justify-between gap-3">
			<div>
				<h2 class="text-sm font-semibold tracking-wide" style="color: var(--color-tron-text)">HOME</h2>
				<p class="text-xs" style="color: var(--color-tron-text-secondary)">
					{#if home.source === 'saved'}
						Saved {when(home.updatedAt)}{home.updatedBy ? ` by ${home.updatedBy}` : ''}
					{:else if home.source === 'calibration'}
						Not Saved Yet · From The {home.cameraName} Calibration {when(home.updatedAt)}
					{:else}
						No Home Yet
					{/if}
				</p>
			</div>
			{#if dirty}
				<span class="rounded-full border border-amber-500/50 px-2 py-0.5 text-xs text-amber-300">Unsaved Changes</span>
			{/if}
		</div>

		<form
			method="POST"
			action="?/save"
			use:enhance={({ action }) => {
				busy = action.search.includes('read') ? 'read' : 'save';
				return async ({ update }) => {
					await update({ reset: false });
					busy = null;
				};
			}}
			class="space-y-2"
		>
			{#each SIDS as sid, i (sid)}
				{@const lim = JOINT_LIMITS[i]}
				{@const saved = home.positions?.[i] ?? null}
				<div class="grid grid-cols-[8rem_1fr] items-start gap-x-3 pb-4 sm:grid-cols-[9rem_1fr]">
					<div class="pt-0.5">
						<div class="text-sm leading-tight" style="color: var(--color-tron-text)">{JOINT_LABELS[i]}</div>
						<div class="text-[10px] leading-tight" style="color: var(--color-tron-text-secondary)">Servo {sid}</div>
					</div>
					<div class="flex flex-wrap items-center gap-1.5">
						<span class="w-24 shrink-0 text-right text-xs" style="color: var(--color-tron-text-secondary)">{lim.lower}</span>
						<div class="relative flex items-center gap-1.5">
							{#each [-50, -10, -1] as d (d)}
								<button type="button" class={nudge} style={nudgeStyle} disabled={!!busy} onclick={() => setValue(i, values[i] + d)} aria-label="minus {-d}">−{-d}</button>
							{/each}
							<input
								id="home-servo-{sid}"
								name="servo{sid}"
								type="number"
								step="1"
								value={values[i]}
								onchange={(e) => { setValue(i, Math.round(Number(e.currentTarget.value))); e.currentTarget.value = String(values[i]); }}
								onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
								class="h-9 w-28 rounded border bg-black/40 px-2 py-1 text-center font-mono text-sm tabular-nums"
								style="border-color: var(--color-tron-border); color: var(--color-tron-text);"
								aria-label="{JOINT_LABELS[i]} Home (steps)"
								title="{lim.min}–{lim.max}"
							/>
							{#each [1, 10, 50] as d (d)}
								<button type="button" class={nudge} style={nudgeStyle} disabled={!!busy} onclick={() => setValue(i, values[i] + d)} aria-label="plus {d}">+{d}</button>
							{/each}
							<div class="pointer-events-none absolute left-0 right-0 top-full mt-1.5 h-2" aria-hidden="true">
								<div class="absolute left-0 right-0 top-[3px] h-0.5 rounded-full" style="background: var(--color-tron-border)"></div>
								{#if saved != null && saved !== values[i]}
									<span class="absolute top-[1px] h-1.5 w-1.5 -translate-x-1/2 rounded-full" style="left: {gauge(saved, i)}%; background: #4ade80"></span>
								{/if}
								<span class="absolute top-0 h-2 w-1 -translate-x-1/2 rounded-sm" style="left: {gauge(values[i], i)}%; background: var(--color-tron-cyan)"></span>
							</div>
						</div>
						<span class="text-xs" style="color: var(--color-tron-text-secondary)">{lim.higher}</span>
						{#if saved != null && saved !== values[i]}
							<span class="ml-2 font-mono text-[10px]" style="color: #4ade80">Saved ● {saved}</span>
						{/if}
					</div>
				</div>
			{/each}

			<div class="flex flex-wrap gap-2 pt-2">
				<button
					type="submit"
					disabled={!!busy || !dirty}
					class="rounded px-3 py-1 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40"
					style="background: rgba(56,189,248,0.15); color: var(--color-tron-cyan); border: 1px solid var(--color-tron-cyan);"
				>
					{busy === 'save' ? 'Saving…' : 'Save'}
				</button>
				<button
					type="submit"
					formaction="?/read"
					disabled={!!busy}
					class="rounded border px-3 py-1 text-sm disabled:cursor-not-allowed disabled:opacity-40"
					style="border-color: var(--color-tron-border); color: var(--color-tron-text);"
				>
					{busy === 'read' ? 'Reading…' : 'Read Arm Position'}
				</button>
				<button
					type="button"
					disabled={!!busy || !dirty || !home.positions}
					onclick={() => home.positions && (values = [...home.positions])}
					class="rounded border px-3 py-1 text-sm disabled:cursor-not-allowed disabled:opacity-40"
					style="border-color: var(--color-tron-border); color: var(--color-tron-text);"
				>
					Revert
				</button>
			</div>
		</form>
	</section>

	<section class="rounded border p-3 sm:p-4" style="border-color: var(--color-tron-border); background: var(--color-tron-surface);">
		<h2 class="mb-2 text-sm font-semibold tracking-wide" style="color: var(--color-tron-text)">CAMERA CHECK</h2>
		{#if !cameras.length}
			<p class="text-xs" style="color: var(--color-tron-text-secondary)">No Camera Calibrations</p>
		{:else}
			<ul class="space-y-1 text-sm">
				{#each cameras as c (c.cameraName)}
					<li class="flex flex-wrap items-center gap-2">
						<span style="color: var(--color-tron-text)">{c.cameraName}</span>
						{#if c.current}
							<span class="rounded-full border border-green-500/50 px-2 py-0.5 text-xs text-green-300">Calibrated At Home</span>
						{:else}
							<span class="rounded-full border border-red-500/50 px-2 py-0.5 text-xs text-red-300">Needs New Calibration At Home</span>
							{#if c.off.length}<span class="text-xs" style="color: var(--color-tron-text-secondary)">Servo {c.off.join(', ')} Differs</span>{/if}
						{/if}
						<a href="/manufacturing/cart-mfg/robot-arm/calibrate/arm" class="text-xs underline" style="color: var(--color-tron-cyan)">Open Camera Check</a>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
</div>
