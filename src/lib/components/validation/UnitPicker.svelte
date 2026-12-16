<script lang="ts">
	// Unit picker in the style of the Sonic Compare recording picker: a toggle button that opens a
	// grid of units (mono UDI + muted detail). Single choice: picking a unit closes the grid.
	// Validation tab: only Released and Validating units are offered, both on by default (2026-12-16).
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

	let open = $state(false);
	let shown = $state<Record<string, boolean>>({ released: true, validating: true });
	const current = $derived(units.find((u) => u.id === value) ?? null);
	const visible = $derived(units.filter((u) => shown[u.status ?? '']));
	const count = (key: string) => units.filter((u) => u.status === key).length;

	function pick(u: Unit) {
		value = u.id;
		open = false;
	}
</script>

<div class="space-y-2 text-sm">
	{#if name}<input type="hidden" {name} {value} />{/if}
	<button
		{id}
		type="button"
		class="flex w-full items-center justify-between gap-2 rounded border border-[var(--color-tron-border)] px-3 text-left"
		style="min-height: 44px;"
		aria-expanded={open}
		onclick={() => (open = !open)}
	>
		{#if current}
			<span><span class="font-mono">{current.udi}</span>{#if current.detail}<span class="tron-text-muted ml-2 text-xs">{current.detail}</span>{/if}</span>
		{:else}
			<span class="tron-text-muted">Choose Unit</span>
		{/if}
		<span>{open ? '▲' : '▼'}</span>
	</button>

	{#if open}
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
		<div class="grid max-h-56 grid-cols-1 gap-x-4 overflow-y-auto rounded bg-[var(--color-tron-bg-secondary)] p-2 sm:grid-cols-2 lg:grid-cols-3">
			{#each visible as u (u.id)}
				<label class="flex cursor-pointer items-center gap-2" style="min-height: 32px;">
					<input type="radio" name={`${id}-pick`} checked={u.id === value} onchange={() => pick(u)} />
					<span class="font-mono">{u.udi}</span>
					{#if u.detail}<span class="tron-text-muted text-xs">{u.detail}</span>{/if}
				</label>
			{:else}
				<span class="tron-text-muted">No Units</span>
			{/each}
		</div>
	{/if}
</div>
