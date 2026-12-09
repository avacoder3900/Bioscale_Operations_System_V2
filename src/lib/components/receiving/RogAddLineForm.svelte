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

	interface Props {
		/** Resolves true when the line was saved, which clears the form. */
		onAdd: (draft: RogLineDraft) => Promise<boolean>;
		/** id of the page's part datalist */
		partsList: string;
	}
	let { onAdd, partsList }: Props = $props();

	let supplierPartNumber = $state('');
	let description = $state('');
	let partPick = $state('');
	let qtyOrdered = $state('');
	let uom = $state('ea');
	let unitsPerPack = $state('1');

	// The datalist shows "PT-123  Name"; the part number is the first word.
	const partNumber = $derived(partPick.trim().split(/\s+/)[0] ?? '');

	async function submit(e: SubmitEvent) {
		e.preventDefault();
		const saved = await onAdd({
			supplierPartNumber, description, partNumber,
			qtyOrdered: String(qtyOrdered), uom, unitsPerPack: String(unitsPerPack)
		});
		if (!saved) return;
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
	<label class="col-span-2 block">
		<span class={labelClass}>Supplier P/N</span>
		<input class="tron-input min-h-[44px] w-full font-mono text-sm" bind:value={supplierPartNumber} autocomplete="off" />
	</label>
	<label class="col-span-2 block">
		<span class={labelClass}>BIMS Part</span>
		<input class="tron-input min-h-[44px] w-full text-sm" list={partsList} bind:value={partPick} autocomplete="off" />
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
	</div>
</form>
