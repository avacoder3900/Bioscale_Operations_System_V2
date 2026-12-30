<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidate } from '$app/navigation';

	// Must match ARM_ACTIVE_DEP in ./+page.server.ts. Repeated as a literal
	// because a +page.server.ts module cannot be imported into client code.
	const ARM_ACTIVE_DEP = 'arm:active';

	let { data, form } = $props();

	// Step size for per-joint single-step jog. 1 step ≈ 0.088° ≈ 0.3 mm at the tip.
	let jointStep = $state(1);
	// Re-check every 2 s for a session started elsewhere, which disables the buttons.
	$effect(() => {
		// Scoped, not invalidateAll(): this only re-runs the load that declared
		// ARM_ACTIVE_DEP, without dragging the arm layout's camera-list and
		// preflight calls to the Pi along with it every 2s.
		const handle = setInterval(() => invalidate(ARM_ACTIVE_DEP), 2000);
		return () => clearInterval(handle);
	});

	const sessionActive = $derived(!!data.active);
</script>

<div class="mx-auto max-w-3xl space-y-5 p-4">
	<div class="flex items-center justify-between">
		<h1 class="text-base font-semibold" style="color: var(--color-tron-cyan)">
			Jog
		</h1>
		<a
			href="/manufacturing/cart-mfg/robot-arm/maintenance/control"
			class="text-xs transition-colors hover:text-[var(--color-tron-cyan)]"
			style="color: var(--color-tron-text-secondary)"
		>
			← Control
		</a>
	</div>

	{#if sessionActive}
		<div class="rounded border border-yellow-500/40 bg-yellow-900/10 p-3 text-sm">
			<p style="color: var(--color-tron-text)">
				<span class="font-medium text-yellow-400">{data.active?.kind}</span> session active —
				jog disabled until it stops. <a href="/manufacturing/cart-mfg/robot-arm/maintenance/control" class="ml-2 underline" style="color: var(--color-tron-cyan)">Go Stop It →</a>
			</p>
		</div>
	{/if}

	<!-- Form result -->
	{#if form?.success}
		<div class="rounded border border-green-500/40 bg-green-900/10 p-3 text-sm text-green-300">
			{form.success}
		</div>
	{:else if form?.error}
		<div class="rounded border border-red-500/40 bg-red-900/10 p-3 text-sm text-red-300">
			{form.error}
		</div>
	{/if}

	<!-- Per-joint single-step jog (precision fallback for the last 0.3 mm) -->
	<section
		class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4"
	>
		<div class="mb-3 flex items-center justify-between">
			<h2 class="text-sm font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">
				Per-Joint Single-Step
			</h2>
			<label class="flex items-center gap-2 text-xs" style="color: var(--color-tron-text-secondary)">
				Step
				<input
					type="number"
					bind:value={jointStep}
					min="1"
					max="100"
					class="w-16 rounded border border-[var(--color-tron-border)] bg-black/40 px-2 py-1 text-sm"
					style="color: var(--color-tron-text)"
				/>
			</label>
		</div>
		<div class="grid grid-cols-5 gap-2">
			{#each [1, 2, 3, 4, 5] as sid (sid)}
				<div class="flex flex-col gap-1">
					<form method="POST" action="?/jogJoint" use:enhance>
						<input type="hidden" name="sid" value={sid} />
						<input type="hidden" name="delta_steps" value={jointStep} />
						<button
							type="submit"
							disabled={sessionActive}
							class="w-full rounded border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/10 px-2 py-2 font-mono text-sm transition-colors hover:bg-[var(--color-tron-cyan)]/20 disabled:opacity-40"
							style="color: var(--color-tron-cyan)"
						>
							J{sid} +
						</button>
					</form>
					<form method="POST" action="?/jogJoint" use:enhance>
						<input type="hidden" name="sid" value={sid} />
						<input type="hidden" name="delta_steps" value={-jointStep} />
						<button
							type="submit"
							disabled={sessionActive}
							class="w-full rounded border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/10 px-2 py-2 font-mono text-sm transition-colors hover:bg-[var(--color-tron-cyan)]/20 disabled:opacity-40"
							style="color: var(--color-tron-cyan)"
						>
							J{sid} −
						</button>
					</form>
				</div>
			{/each}
		</div>
	</section>

	<!-- Torque controls -->
	<section class="grid grid-cols-2 gap-3 text-xs">
		<form method="POST" action="?/torqueOn" use:enhance>
			<button
				type="submit"
				disabled={sessionActive}
				class="w-full rounded border border-emerald-500/50 bg-emerald-900/10 px-3 py-2 font-medium text-emerald-300 transition-colors hover:bg-emerald-900/20 disabled:opacity-40"
			>
				Torque On
			</button>
		</form>
		<form method="POST" action="?/torqueOff" use:enhance>
			<button
				type="submit"
				disabled={sessionActive}
				class="w-full rounded border border-red-500/50 bg-red-900/10 px-3 py-2 font-medium text-red-300 transition-colors hover:bg-red-900/20 disabled:opacity-40"
			>
				Torque Off
			</button>
		</form>
	</section>
</div>
