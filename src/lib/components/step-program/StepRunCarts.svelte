<script lang="ts">
	/**
	 * The Step Run panel's Carts box: Cart / Barcode / Decision / Outcome / Cart Check,
	 * six rows tall, scrolling for more, the header pinned. The cart the run is on is
	 * highlighted and kept in view.
	 */
	import type { StepRunView } from '$lib/server/step-program/service';

	type CartRow = StepRunView['cartOutcomes'][number];

	let { carts, total, currentCart = null }: { carts: CartRow[]; total: number; currentCart?: number | null } = $props();

	/** Rows visible before the box scrolls. */
	const VISIBLE_ROWS = 6;

	const piChecks = $derived(carts.some((c) => c.decidedOnPi || c.checkDisagrees));
	const filled = $derived(carts.filter((c) => c.outcome === 'filled').length);
	const skipped = $derived(carts.filter((c) => c.outcome === 'skipped').length);

	let box = $state<HTMLDivElement | null>(null);
	$effect(() => {
		const n = currentCart;
		const el = box;
		if (n == null || !el) return;
		const row = el.querySelector<HTMLTableRowElement>(`tr[data-cart="${n}"]`);
		const head = el.querySelector('thead');
		if (!row) return;
		const headH = head?.getBoundingClientRect().height ?? 0;
		const top = row.offsetTop - headH;
		const bottom = row.offsetTop + row.offsetHeight;
		if (top < el.scrollTop) el.scrollTop = top;
		else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
	});
</script>

<div class="rounded border border-[var(--color-tron-border)] bg-black/30 p-3 space-y-2">
	<div class="flex flex-wrap items-center justify-between gap-2 text-[length:var(--step-status)]">
		<span class="font-semibold" style="color: var(--color-tron-text)">Carts</span>
		<span class="text-[length:var(--step-detail)]" style="color: var(--color-tron-text-secondary)">
			{filled} of {total} Filled{#if skipped} · {skipped} Skipped{/if}
		</span>
	</div>
	<div
		bind:this={box}
		class="overflow-y-auto text-[length:var(--step-table)]"
		style="max-height: calc({VISIBLE_ROWS + 1} * 1.9em)"
		data-testid="step-run-carts"
	>
		<table class="w-full text-left">
			<thead class="sticky top-0 z-10 bg-[var(--color-tron-bg-primary)]" style="color: var(--color-tron-text-secondary)">
				<tr class="h-[1.9em]"><th class="pr-3">Cart</th><th class="pr-3">Barcode</th><th class="pr-3">Decision</th><th class={piChecks ? 'pr-3' : ''}>Outcome</th>{#if piChecks}<th>Cart Check</th>{/if}</tr>
			</thead>
			<tbody>
				{#each carts as c (c.cart)}
					<tr
						data-cart={c.cart}
						class="h-[1.9em] {c.cart === currentCart ? 'bg-[var(--color-tron-cyan)]/10 outline outline-1 -outline-offset-1 outline-[var(--color-tron-cyan)]' : ''}"
						style="color: var(--color-tron-text)"
					>
						<td class="pr-3 pl-1 font-mono">{c.cart}</td>
						<td class="pr-3 font-mono max-w-[14rem] truncate" title={c.barcode ?? ''}>{c.barcode ?? '—'}</td>
						<td class="pr-3">{c.decision === 'fill' ? 'Fill' : c.decision === 'skip' ? 'Skip' : '—'}</td>
						<td class="{c.outcome === 'filled' ? 'text-green-300' : c.outcome === 'skipped' ? 'text-red-300' : ''} {piChecks ? 'pr-3' : ''}">{c.outcome === 'filled' ? 'Filled' : c.outcome === 'skipped' ? 'Skipped' : '—'}</td>
						{#if piChecks}
							<td>
								{#if c.checkDisagrees}
									<span class="rounded border border-amber-500/50 bg-amber-900/15 px-1.5 font-semibold text-amber-300" title={c.checkDisagrees.reason ?? ''}>⚠ BIMS Says {c.checkDisagrees.decision === 'fill' ? 'Fill' : 'Skip'}</span>
								{:else if c.decidedOnPi}
									On Pi
								{:else}
									Live
								{/if}
							</td>
						{/if}
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
</div>
