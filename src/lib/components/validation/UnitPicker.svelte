<script lang="ts">
	// Unit picker: the round SPU bubbles of the Sonic Compare page ("SPU 210"), one choice.
	// Validation tab: only Released and Validating units are offered, both filters on by default (2026-12-16).
	type Unit = { id: string; udi: string; status?: string | null; detail?: string | null };
	const STATUS_FILTERS = [
		{ key: 'released', label: 'Released' },
		{ key: 'validating', label: 'Validating' }
	] as const;
	let {
		id,
		units,
		value = $bindable(''),
		name = undefined
	}: { id: string; units: Unit[]; value?: string; name?: string } = $props();

	let shown = $state<Record<string, boolean>>({ released: true, validating: true });
	const count = (key: string) => units.filter((u) => u.status === key).length;
	/** "BT-M01-0000-0210" → "SPU 210"; anything else unchanged (same as the Compare page). */
	const short = (udi: string) => {
		const m = /-0*(\d+)$/.exec(udi);
		return m ? `SPU ${m[1]}` : udi;
	};
	const visible = $derived(
		units
			.filter((u) => shown[u.status ?? ''] || u.id === value)
			.map((u) => ({ ...u, short: short(u.udi) }))
			.sort((a, b) => a.short.localeCompare(b.short, undefined, { numeric: true }))
	);
</script>

<div {id} class="space-y-2">
	{#if name}<input type="hidden" {name} {value} />{/if}
	<div class="flex flex-wrap gap-2 text-xs">
		{#each STATUS_FILTERS as f (f.key)}
			<button
				type="button"
				class="rounded border px-3 {shown[f.key] ? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : 'border-[var(--color-tron-border)] tron-text-muted'}"
				style="min-height: 32px;"
				aria-pressed={shown[f.key]}
				onclick={() => (shown = { ...shown, [f.key]: !shown[f.key] })}
			>
				{f.label} · {count(f.key)}
			</button>
		{/each}
	</div>
	<div class="flex flex-wrap gap-2">
		{#each visible as u (u.id)}
			<button
				type="button"
				onclick={() => (value = u.id)}
				aria-pressed={u.id === value}
				title={u.udi}
				class="rounded-full border px-3 font-mono text-sm {u.id === value
					? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)]'
					: 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)]'}"
				style="min-height: 40px;"
			>
				{u.short}
			</button>
		{:else}
			<p class="tron-text-muted text-sm">No Units</p>
		{/each}
	</div>
</div>
