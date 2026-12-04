<script lang="ts">
	/**
	 * Calibrate → Home (2026-12-04): the one shared Home, servos 1–5.
	 * Slider + number box per servo, Read Arm Position fills them from the
	 * follower, Save stores them in BIMS. Nothing moves the arm here; Return
	 * Home (the arm card) drives to the saved value.
	 */
	import { enhance } from '$app/forms';
	import { JOINT_LABELS } from '$lib/robot-arm/animation';
	import type { SharedHome } from '$lib/server/robot-arm-home';

	let { data, form } = $props();

	const SIDS = [1, 2, 3, 4, 5];
	const limits = $derived((data.limits ?? SIDS.map(() => [0, 4095])) as [number, number][]);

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
		const [lo, hi] = limits[i];
		values[i] = Math.max(lo, Math.min(hi, Math.round(raw)));
	}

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
				<div class="grid grid-cols-[9rem_1fr_6rem] items-center gap-3">
					<label for="home-servo-{sid}" class="text-sm" style="color: var(--color-tron-text)">{JOINT_LABELS[i]} ({sid})</label>
					<input
						type="range"
						min={limits[i][0]}
						max={limits[i][1]}
						step="1"
						value={values[i]}
						oninput={(e) => setValue(i, Number(e.currentTarget.value))}
						aria-label="{JOINT_LABELS[i]} Slider"
					/>
					<input
						id="home-servo-{sid}"
						name="servo{sid}"
						type="number"
						min={limits[i][0]}
						max={limits[i][1]}
						step="1"
						value={values[i]}
						onchange={(e) => setValue(i, Number(e.currentTarget.value))}
						class="w-full rounded border px-2 py-1 text-right font-mono text-sm"
						style="border-color: var(--color-tron-border); background: var(--color-tron-bg); color: var(--color-tron-text);"
					/>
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
