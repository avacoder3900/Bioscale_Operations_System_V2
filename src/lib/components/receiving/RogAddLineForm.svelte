<script lang="ts">
	import { TronButton } from '$lib/components/ui';

	export interface RogLineDraft {
		supplierPartNumber: string;
		description: string;
		partNumber: string;
		qtyOrdered: string;
		uom: string;
		unitsPerPack: string;
	}

	export interface RogPartOption {
		partNumber: string;
		name: string;
		supplierPartNumber: string;
		vendorPartNumber: string;
		uom: string;
	}
	/** A line read from the paperwork that is not on the PO. */
	export interface RogLineSuggestion {
		supplierPartNumber: string;
		buyerPartNumber: string;
		description: string;
		qtyOrdered: number;
		uom: string;
		unitsPerPack: number;
	}

	interface Props {
		/** Resolves true when the line was saved, which clears the form. */
		onAdd: (draft: RogLineDraft) => Promise<boolean>;
		/** id of the page's part datalist */
		partsList: string;
		/** The parts behind that datalist, so one part number can fill in the other. */
		parts?: RogPartOption[];
		/** Read lines not on the PO. The first one fills an empty form. */
		suggestions?: RogLineSuggestion[];
	}
	let { onAdd, partsList, parts = [], suggestions = [] }: Props = $props();

	let supplierPartNumber = $state('');
	let description = $state('');
	let partPick = $state('');
	let qtyOrdered = $state('');
	let uom = $state('ea');
	let unitsPerPack = $state('1');

	// The datalist shows "PT-123  Name"; the part number is the first word.
	const partNumber = $derived(partPick.trim().split(/\s+/)[0] ?? '');

	const pnKey = (v: string) => v.replace(/\s+/g, '').toUpperCase();
	const pick = (p: RogPartOption) => `${p.partNumber}  ${p.name}`;
	/** The one BIMS part that carries this supplier number; none when several do. */
	function partForSupplierPn(spn: string): RogPartOption | undefined {
		const k = pnKey(spn);
		if (!k) return undefined;
		const hits = parts.filter((p) => pnKey(p.supplierPartNumber) === k || pnKey(p.vendorPartNumber) === k || pnKey(p.partNumber) === k);
		return hits.length === 1 ? hits[0] : undefined;
	}
	const partByNumber = (pn: string) => parts.find((p) => p.partNumber === pn);

	// Each part number fills in what the other leaves empty. Nothing typed is overwritten.
	function supplierPnEntered() {
		if (partPick.trim()) return;
		const part = partForSupplierPn(supplierPartNumber);
		if (!part) return;
		partPick = pick(part);
		if (!description.trim()) description = part.name;
	}
	function partPicked() {
		const part = partByNumber(partNumber);
		if (!part) return;
		if (!supplierPartNumber.trim()) supplierPartNumber = part.supplierPartNumber || part.vendorPartNumber;
		if (!description.trim()) description = part.name;
	}

	function fill(s: RogLineSuggestion) {
		held = false;
		supplierPartNumber = s.supplierPartNumber || s.buyerPartNumber;
		description = s.description;
		const part = (s.buyerPartNumber && partByNumber(s.buyerPartNumber)) || partForSupplierPn(s.supplierPartNumber);
		partPick = part ? pick(part) : '';
		qtyOrdered = s.qtyOrdered > 0 ? String(s.qtyOrdered) : '';
		uom = s.uom || 'ea';
		unitsPerPack = String(s.unitsPerPack || 1);
	}
	// An empty form takes the next line the paperwork has that the PO does not.
	const untouched = $derived(!supplierPartNumber && !description && !partPick && !qtyOrdered);
	$effect(() => {
		if (untouched && !held && suggestions.length) fill(suggestions[0]);
	});
	// Emptied by hand, the form stays empty: the lines from the paperwork stay one press away.
	let held = $state(false);
	function clear() {
		held = true;
		supplierPartNumber = '';
		description = '';
		partPick = '';
		qtyOrdered = '';
		uom = 'ea';
		unitsPerPack = '1';
	}

	async function submit(e: SubmitEvent) {
		e.preventDefault();
		const saved = await onAdd({
			supplierPartNumber, description, partNumber,
			qtyOrdered: String(qtyOrdered), uom, unitsPerPack: String(unitsPerPack)
		});
		if (!saved) return;
		held = false;
		supplierPartNumber = '';
		description = '';
		partPick = '';
		qtyOrdered = '';
		uom = 'ea';
		unitsPerPack = '1';
	}

	const labelClass = 'mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]';
</script>

<form class="mt-4 grid grid-cols-2 gap-3 border-t border-[var(--color-tron-border)] pt-4 sm:grid-cols-6" onsubmit={submit}>
	<h3 class="col-span-2 text-sm font-semibold text-[var(--color-tron-text)] sm:col-span-6">Add Line</h3>
	{#if suggestions.length}
		<div class="col-span-2 flex flex-wrap items-center gap-2 sm:col-span-6">
			<span class={labelClass.replace('mb-1 block', '')}>Read From PO, Not Yet Added</span>
			{#each suggestions as s (s.supplierPartNumber + '|' + s.buyerPartNumber)}
				<TronButton size="sm" class="min-h-[44px] !border !border-[var(--color-tron-cyan)]/70 font-mono" onclick={() => fill(s)}>
					{s.supplierPartNumber || s.buyerPartNumber}
				</TronButton>
			{/each}
		</div>
	{/if}
	<label class="col-span-2 block">
		<span class={labelClass}>Supplier P/N</span>
		<input class="tron-input min-h-[44px] w-full font-mono text-sm" bind:value={supplierPartNumber} onchange={supplierPnEntered} autocomplete="off" />
	</label>
	<label class="col-span-2 block">
		<span class={labelClass}>BIMS Part</span>
		<input class="tron-input min-h-[44px] w-full text-sm" list={partsList} bind:value={partPick} onchange={partPicked} autocomplete="off" />
	</label>
	<label class="col-span-2 block">
		<span class={labelClass}>Description</span>
		<input class="tron-input min-h-[44px] w-full text-sm" bind:value={description} autocomplete="off" />
	</label>
	<label class="block">
		<span class={labelClass}>Quantity Ordered</span>
		<input class="tron-input min-h-[44px] w-full font-mono text-sm" type="number" min="0" step="any" inputmode="decimal" bind:value={qtyOrdered} />
	</label>
	<label class="block">
		<span class={labelClass}>Unit</span>
		<input class="tron-input min-h-[44px] w-full text-sm" bind:value={uom} autocomplete="off" />
	</label>
	<label class="block">
		<span class={labelClass}>Units Per Pack</span>
		<input class="tron-input min-h-[44px] w-full font-mono text-sm" type="number" min="1" step="any" inputmode="decimal" bind:value={unitsPerPack} />
	</label>
	<div class="col-span-2 flex items-end sm:col-span-3">
		<TronButton type="submit" class="min-h-[44px] w-full sm:w-auto" disabled={!qtyOrdered || (!supplierPartNumber.trim() && !partNumber)}>
			Add Line
		</TronButton>
		{#if suggestions.length && !untouched}
			<TronButton class="ml-2 min-h-[44px]" onclick={clear}>Clear</TronButton>
		{/if}
	</div>
</form>
