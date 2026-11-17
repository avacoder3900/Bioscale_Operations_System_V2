<script lang="ts">
	import { enhance } from '$app/forms';

	let { data, form } = $props();

	let showAdd = $state(false);

	const fmt = (d: string | null) => (d ? new Date(d).toLocaleString() : '—');
</script>

<div class="space-y-6">
	<div class="flex items-center justify-between">
		<h2 class="text-lg font-semibold text-[var(--color-tron-text)]">Metrology Tools</h2>
		<button
			type="button"
			onclick={() => (showAdd = !showAdd)}
			class="min-h-[44px] rounded-lg border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/20 px-4 py-2 text-sm font-medium text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/30"
		>
			{showAdd ? 'Cancel' : '+ Add Tool'}
		</button>
	</div>

	{#if form?.error}
		<div class="rounded border border-red-500/30 bg-red-900/20 px-4 py-3 text-sm text-red-300">{form.error}</div>
	{/if}

	{#if showAdd}
		<form
			method="POST"
			action="?/create"
			use:enhance
			class="space-y-3 rounded-lg border border-[var(--color-tron-cyan)]/30 bg-[var(--color-tron-surface)] p-4"
		>
			<h3 class="text-sm font-semibold text-[var(--color-tron-cyan)]">New Metrology Tool</h3>
			<div class="grid gap-3 sm:grid-cols-3">
				<label class="block">
					<span class="mb-1 block text-xs text-[var(--color-tron-text-secondary)]">Name</span>
					<input name="name" type="text" class="tron-input w-full" style="min-height: 44px" required />
				</label>
				<label class="block">
					<span class="mb-1 block text-xs text-[var(--color-tron-text-secondary)]">X Board (Tool PCB)</span>
					<input name="xDeviceId" list="metro-spus" class="tron-input w-full" style="min-height: 44px" placeholder="Particle Device ID" required />
				</label>
				<label class="block">
					<span class="mb-1 block text-xs text-[var(--color-tron-text-secondary)]">Y Board</span>
					<input name="yDeviceId" list="metro-spus" class="tron-input w-full" style="min-height: 44px" placeholder="Particle Device ID" required />
				</label>
			</div>
			<datalist id="metro-spus">
				{#each data.spus as s (s._id)}
					<option value={s.deviceId}>{s.udi}</option>
				{/each}
			</datalist>
			<button type="submit" class="min-h-[44px] rounded-lg bg-[var(--color-tron-cyan)]/20 px-4 py-2 text-sm font-medium text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/30">
				Create Tool
			</button>
		</form>
	{/if}

	{#if data.tools.length === 0}
		<p class="text-sm text-[var(--color-tron-text-secondary)]">No Metrology Tools</p>
	{:else}
		<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
			{#each data.tools as t (t._id)}
				<a
					href="/equipment/metrology/{t._id}"
					class="block rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-4 transition-colors hover:border-[var(--color-tron-cyan)]/50"
				>
					<div class="font-medium text-[var(--color-tron-text)]">{t.name}</div>
					<div class="mt-2 space-y-1 text-xs text-[var(--color-tron-text-secondary)]">
						<div>X: {t.xDevice?.label || t.xDevice?.deviceId}</div>
						<div>Y: {t.yDevice?.label || t.yDevice?.deviceId}</div>
						<div>Runs: {t.runCount} · Last: {fmt(t.lastRunAt)}</div>
					</div>
				</a>
			{/each}
		</div>
	{/if}
</div>
