<script lang="ts">
	import { enhance } from '$app/forms';

	type Part = { _id: string; partNumber: string; name: string; category?: string | null; inventoryCount?: number | null; unitOfMeasure?: string | null };

	type Lot = { lotId: string; lotNumber: string; partId: string; remaining: number; counted: boolean };

	let { data, form }: { data: { parts: Part[]; lots: Lot[] }; form: any } = $props();

	const REASONS = ['Build', 'R&D', 'Damaged', 'Other'];
	const SHOWN = 60;

	let query = $state('');
	let picked = $state<Part | null>(null);
	let quantity = $state(1);
	let reason = $state('Build');
	let note = $state('');
	let confirmBelowZero = $state(false);
	let saving = $state(false);
	let lotId = $state('');
	const lots = $derived(picked ? data.lots.filter((l) => l.partId === picked!._id) : []);
	const lot = $derived(lots.find((l) => l.lotId === lotId));
	const overLot = $derived(!!lot && lot.counted && Number(quantity) > lot.remaining);

	const matches = $derived.by(() => {
		const q = query.trim().toLowerCase();
		if (!q) return data.parts;
		return data.parts.filter((p) => p.partNumber?.toLowerCase().includes(q) || p.name?.toLowerCase().includes(q));
	});

	const onHand = $derived(Number(picked?.inventoryCount ?? 0));
	const belowZero = $derived(Number(quantity) > onHand);

	function open(part: Part) {
		picked = part;
		quantity = 1;
		reason = 'Build';
		note = '';
		lotId = '';
		confirmBelowZero = false;
	}

	function step(by: number) {
		quantity = Math.max(1, Math.round((Number(quantity) || 0) + by));
		confirmBelowZero = false;
	}
</script>

<div class="flex flex-col gap-3">
	{#if form?.message && !picked}
		<p class="app-msg" role="status">{form.message}</p>
	{/if}

	<input class="app-input" type="search" placeholder="Search Parts" autocomplete="off" autocapitalize="off" bind:value={query} />

	<ul class="flex flex-col gap-2">
		{#each matches.slice(0, SHOWN) as part (part._id)}
			<li>
				<button type="button" class="app-row" onclick={() => open(part)}>
					<span class="min-w-0">
						<span class="block truncate font-semibold">{part.name}</span>
						<span class="app-muted block truncate">{part.partNumber}</span>
					</span>
					<span class="shrink-0 text-right">
						<span class="block text-lg font-bold tabular-nums">{part.inventoryCount ?? 0}</span>
						<span class="app-muted block">{part.unitOfMeasure ?? 'ea'}</span>
					</span>
				</button>
			</li>
		{/each}
	</ul>

	{#if matches.length === 0}
		<p class="app-muted">No parts match.</p>
	{:else if matches.length > SHOWN}
		<p class="app-muted">Showing {SHOWN} of {matches.length}.</p>
	{/if}
</div>

{#if picked}
	<div class="app-sheet-backdrop" role="presentation" onclick={(e) => { if (e.target === e.currentTarget && !saving) picked = null; }}>
		<form
			class="app-sheet flex flex-col gap-4"
			method="POST"
			action="?/deduct"
			use:enhance={({ cancel }) => {
				if (belowZero && !confirmBelowZero) {
					confirmBelowZero = true;
					cancel();
					return;
				}
				saving = true;
				return async ({ result, update }) => {
					saving = false;
					if (result.type === 'success') picked = null;
					await update();
				};
			}}
		>
			<input type="hidden" name="partId" value={picked._id} />
			<input type="hidden" name="reason" value={reason} />
			<input type="hidden" name="lot" value={lotId} />

			<div>
				<h2 class="text-lg font-bold">{picked.name}</h2>
				<p class="app-muted">{picked.partNumber} · On Hand {onHand} {picked.unitOfMeasure ?? 'ea'}</p>
			</div>

			<div class="flex items-center gap-3">
				<button type="button" class="app-btn w-14 text-2xl" onclick={() => step(-1)} aria-label="Less">−</button>
				<input class="app-input text-center text-2xl font-bold tabular-nums" name="quantity" type="number" inputmode="decimal" min="0" step="any" aria-label="Quantity" bind:value={quantity} oninput={() => (confirmBelowZero = false)} />
				<button type="button" class="app-btn w-14 text-2xl" onclick={() => step(1)} aria-label="More">+</button>
			</div>

			<div class="grid grid-cols-4 gap-2">
				{#each REASONS as r (r)}
					<button type="button" class="app-btn px-1 text-sm" class:app-btn-primary={reason === r} aria-pressed={reason === r} onclick={() => (reason = r)}>{r}</button>
				{/each}
			</div>

			{#if lots.length}
				<select class="app-input" aria-label="Lot" bind:value={lotId}>
					<option value="">No Lot</option>
					{#each lots as l (l.lotId)}
						<option value={l.lotId}>{l.lotNumber || l.lotId}{l.counted ? ` · ${l.remaining} Left` : ''}</option>
					{/each}
				</select>
			{/if}

			<input class="app-input" name="note" placeholder="Note" autocomplete="off" bind:value={note} />

			{#if form?.error}
				<p class="app-msg error" role="alert">{form.error}</p>
			{/if}
			{#if overLot && lot}
				<p class="app-msg error" role="alert">⚠ Lot {lot.lotNumber || lot.lotId} Has {lot.remaining} Left</p>
			{/if}
			{#if belowZero && confirmBelowZero}
				<p class="app-msg error" role="alert">⚠ This takes stock below zero</p>
			{/if}

			<div class="grid grid-cols-2 gap-2">
				<button type="button" class="app-btn" disabled={saving} onclick={() => (picked = null)}>Cancel</button>
				<button type="submit" class="app-btn app-btn-primary" disabled={saving || overLot || !(Number(quantity) > 0)}>
					{saving ? 'Saving' : belowZero && confirmBelowZero ? 'Deduct Anyway' : 'Deduct'}
				</button>
			</div>
		</form>
	</div>
{/if}
