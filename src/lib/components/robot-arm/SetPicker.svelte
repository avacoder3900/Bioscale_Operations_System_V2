<script lang="ts">
	/**
	 * The Robot Arm Set picker on the Teach, Calibrate and Maintenance tabs (2026-12-10).
	 * Looks like the robot menu on the Run card. Picking posts to /api/robot-arm/set
	 * (the same cookie as Run's switchSet), then every load re-reads the picked Set.
	 * Also in the ARM STATUS card (2026-12-15): both copies read and write the same cookie,
	 * so a pick in one shows in the other and in the Run and Stage robot menus.
	 * Text size: var(--arm-text-body) by default, or the `size` prop (a CSS length).
	 */
	import { invalidateAll } from '$app/navigation';

	interface Props {
		sets: { _id: string; name: string }[];
		setId: string | null;
		size?: string;
	}
	let { sets, setId, size = 'var(--arm-text-body)' }: Props = $props();

	let open = $state(false);
	let switching = $state(false);
	let error = $state<string | null>(null);

	const picked = $derived(sets.find((s) => s._id === setId) ?? null);

	async function pick(id: string) {
		switching = true;
		error = null;
		try {
			const res = await fetch('/api/robot-arm/set', {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ setId: id })
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
				error = body?.error ?? body?.message ?? 'Switch Failed';
				return;
			}
			await invalidateAll();
		} catch {
			error = 'Switch Failed';
		} finally {
			switching = false;
			open = false;
		}
	}
</script>

<div class="flex flex-wrap items-center gap-2" style="font-size: {size}">
	<div class="relative" onfocusout={(e) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) open = false; }}>
		<button type="button" onclick={() => (open = !open)} disabled={switching}
			title="Switch Set" aria-haspopup="menu" aria-expanded={open}
			class="flex items-center gap-1 rounded border border-transparent px-1 py-0.5 font-semibold hover:border-[var(--color-tron-border)] disabled:opacity-100 disabled:hover:border-transparent"
			style="color: var(--color-tron-text)">
			<span class="truncate">{picked?.name ?? 'No Set Chosen'}</span>
			<svg class="h-3 w-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" style="color: var(--color-tron-text-secondary)"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" /></svg>
		</button>
		{#if open}
			<div role="menu" class="absolute left-0 top-full z-20 mt-1 min-w-40 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] p-1 shadow-lg">
				{#each sets as s (s._id)}
					{@const on = s._id === setId}
					<button type="button" role="menuitem" disabled={switching} onclick={() => pick(s._id)}
						class="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-[var(--color-tron-bg-tertiary)] {on ? 'text-[var(--color-tron-cyan)]' : ''}"
						style={on ? '' : 'color: var(--color-tron-text)'}>
						<span class="w-3 shrink-0">{on ? '•' : ''}</span>
						<span class="truncate">{s.name}</span>
					</button>
				{/each}
			</div>
		{/if}
	</div>
	{#if error}<span class="text-red-300">{error}</span>{/if}
</div>
