<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { TronCard, TronButton, TronBadge } from '$lib/components/ui';
	import { SvelteSet, SvelteURLSearchParams } from 'svelte/reactivity';
	import { SPU_PART_CLASSIFICATIONS, CARTRIDGE_PART_CATEGORIES } from '$lib/part-categories';

	let { data, form } = $props();

	// Tab state from URL
	const params = page.url.searchParams;
	let activeTab = $state<'spu' | 'used' | 'cartridge' | 'scanned'>(
		params.get('tab') === 'cartridge' ? 'cartridge'
		: params.get('tab') === 'scanned' ? 'scanned'
		: params.get('tab') === 'used' ? 'used'
		: 'spu'
	);

	// Cartridge parts state
	let cartSearchQuery = $state('');
	let cartAddOpen = $state(false);
	let spuAddOpen = $state(false);

	// SPU-INV-09: used parts + subassemblies
	let usedAddOpen = $state(false);
	let subCreateOpen = $state(false);
	let expandedSub = $state<string | null>(null);
	let buildQty = $state(1);
	let spuNewPartNumber = $state('');
	let subNewPartNumber = $state('');
	type SubComponent = { id: string; partNumber: string; name: string; quantity: number };
	let subComponents = $state<SubComponent[]>([]);
	let subPickId = $state('');
	let subPickQty = $state(1);

	function addSubComponent() {
		const pick = data.subassemblyChildCandidates.find((c: { id: string }) => c.id === subPickId);
		if (!pick || subComponents.some((c) => c.id === pick.id)) return;
		subComponents.push({ ...pick, quantity: Math.max(1, Math.floor(subPickQty) || 1) });
		subPickId = '';
		subPickQty = 1;
	}
	let cartEditId = $state<string | null>(null);

	type CartSortColumn = 'partNumber' | 'name' | 'category' | 'quantityPerUnit' | 'inventoryCount' | 'unitCost' | 'totalValue';
	let cartSortColumn = $state<CartSortColumn>('partNumber');
	let cartSortDirection = $state<SortDirection>('asc');

	function toggleCartSort(column: CartSortColumn) {
		if (cartSortColumn !== column) {
			cartSortColumn = column;
			cartSortDirection = 'asc';
		} else if (cartSortDirection === 'asc') {
			cartSortDirection = 'desc';
		} else if (cartSortDirection === 'desc') {
			cartSortDirection = null;
		} else {
			cartSortDirection = 'asc';
		}
	}

	let filteredCartridgeParts = $derived.by(() => {
		let items = data.cartridgeParts ?? [];
		if (cartSearchQuery) {
			const q = cartSearchQuery.toLowerCase();
			items = items.filter(
				(i: { partNumber: string; name: string; manufacturer?: string | null }) =>
					i.partNumber.toLowerCase().includes(q) ||
					i.name.toLowerCase().includes(q) ||
					i.manufacturer?.toLowerCase().includes(q)
			);
		}
		if (cartSortDirection) {
			const dir = cartSortDirection === 'asc' ? 1 : -1;
			items = [...items].sort((a: Record<string, unknown>, b: Record<string, unknown>) => {
				const av = a[cartSortColumn];
				const bv = b[cartSortColumn];
				if (av == null && bv == null) return 0;
				if (av == null) return 1;
				if (bv == null) return -1;
				if (typeof av === 'string' && typeof bv === 'string') return av.localeCompare(bv) * dir;
				return ((av as number) - (bv as number)) * dir;
			});
		}
		return items;
	});

	// Scanned inventory tab state
	type ScannedSortColumn = 'partNumber' | 'name' | 'category' | 'stock' | 'unitCost' | 'totalValue' | 'txCount' | 'lastTxAt' | 'lastSource';
	let scannedSortColumn = $state<ScannedSortColumn>('partNumber');
	let scannedSortDirection = $state<SortDirection>('asc');
	let scannedSearchQuery = $state('');

	function toggleScannedSort(column: ScannedSortColumn) {
		if (scannedSortColumn !== column) {
			scannedSortColumn = column;
			scannedSortDirection = 'asc';
		} else if (scannedSortDirection === 'asc') {
			scannedSortDirection = 'desc';
		} else if (scannedSortDirection === 'desc') {
			scannedSortDirection = null;
		} else {
			scannedSortDirection = 'asc';
		}
	}

	let filteredScannedItems = $derived.by(() => {
		let items = data.scannedItems ?? [];
		if (scannedSearchQuery) {
			const q = scannedSearchQuery.toLowerCase();
			items = items.filter(
				(i: any) =>
					i.partNumber.toLowerCase().includes(q) ||
					i.name.toLowerCase().includes(q) ||
					i.category?.toLowerCase().includes(q)
			);
		}
		if (scannedSortDirection) {
			const dir = scannedSortDirection === 'asc' ? 1 : -1;
			items = [...items].sort((a: Record<string, unknown>, b: Record<string, unknown>) => {
				const av = a[scannedSortColumn];
				const bv = b[scannedSortColumn];
				if (av == null && bv == null) return 0;
				if (av == null) return 1;
				if (bv == null) return -1;
				if (typeof av === 'string' && typeof bv === 'string') return av.localeCompare(bv) * dir;
				return ((av as number) - (bv as number)) * dir;
			});
		}
		return items;
	});

	function stockColor(stock: number): string {
		if (stock <= 0) return 'text-[var(--color-tron-red)]';
		if (stock <= 10) return 'text-yellow-400';
		return '';
	}

	function switchTab(tab: 'spu' | 'used' | 'cartridge' | 'scanned') {
		activeTab = tab;
		const url = new URL(page.url);
		url.searchParams.set('tab', tab);
		history.replaceState(history.state, '', url.toString());
	}

	// Read initial filter state from URL params
	let searchQuery = $state(params.get('q') ?? '');
	let selectedCategory = $state(params.get('cat') ?? 'all');
	let filtersOpen = $state(!!params.get('fo'));
	let lowStockOpen = $state(false);
	let lowInventoryOpen = $state(false);
	let lowInvTab = $state<'zero' | 'low'>('zero');

	// Numeric range filters (initialized from URL)
	let invMin = $state(params.get('invMin') ?? '');
	let invMax = $state(params.get('invMax') ?? '');
	let costMin = $state(params.get('costMin') ?? '');
	let costMax = $state(params.get('costMax') ?? '');
	let valMin = $state(params.get('valMin') ?? '');
	let valMax = $state(params.get('valMax') ?? '');
	let ltMin = $state(params.get('ltMin') ?? '');
	let ltMax = $state(params.get('ltMax') ?? '');

	// Classification multi-select (initialized from URL)
	let selectedClassifications = new SvelteSet<string>(params.getAll('cls'));

	// Manufacturer text search
	let manufacturerSearch = $state(params.get('mfr') ?? '');

	// Derive available manufacturers and classifications from data
	let manufacturers = $derived(
		[...new Set(data.items.map((i) => i.manufacturer).filter(Boolean))].sort() as string[]
	);
	let classifications = $derived(
		[...new Set(data.items.map((i) => i.category).filter(Boolean))].sort() as string[]
	);

	// Low inventory derived lists from lowestInventory data
	let zeroItems = $derived(
		(data.lowestInventory ?? []).filter((i: { inventoryCount: number }) => i.inventoryCount <= 0)
	);
	let lowItems = $derived(
		(data.lowestInventory ?? []).filter((i: { inventoryCount: number }) => i.inventoryCount > 0)
	);

	// Count active filters
	let activeFilterCount = $derived.by(() => {
		let count = 0;
		if (invMin || invMax) count++;
		if (costMin || costMax) count++;
		if (valMin || valMax) count++;
		if (ltMin || ltMax) count++;
		if (selectedClassifications.size > 0) count++;
		if (manufacturerSearch) count++;
		return count;
	});

	// Sync filter state to URL (without triggering navigation/load)
	$effect(() => {
		const p = new SvelteURLSearchParams();
		if (searchQuery) p.set('q', searchQuery);
		if (selectedCategory !== 'all') p.set('cat', selectedCategory);
		if (filtersOpen) p.set('fo', '1');
		if (invMin) p.set('invMin', invMin);
		if (invMax) p.set('invMax', invMax);
		if (costMin) p.set('costMin', costMin);
		if (costMax) p.set('costMax', costMax);
		if (valMin) p.set('valMin', valMin);
		if (valMax) p.set('valMax', valMax);
		if (ltMin) p.set('ltMin', ltMin);
		if (ltMax) p.set('ltMax', ltMax);
		for (const cls of selectedClassifications) p.append('cls', cls);
		if (manufacturerSearch) p.set('mfr', manufacturerSearch);

		const qs = p.toString();
		const url = qs ? `${page.url.pathname}?${qs}` : page.url.pathname;
		history.replaceState(history.state, '', url);
	});

	function clearAllFilters() {
		invMin = '';
		invMax = '';
		costMin = '';
		costMax = '';
		valMin = '';
		valMax = '';
		ltMin = '';
		ltMax = '';
		selectedClassifications.clear();
		manufacturerSearch = '';
		selectedCategory = 'all';
		searchQuery = '';
	}

	type SortColumn =
		| 'partNumber'
		| 'name'
		| 'category'
		| 'quantityPerUnit'
		| 'inventoryCount'
		| 'unitCost'
		| 'totalValue'
		| 'leadTimeDays';
	type SortDirection = 'asc' | 'desc' | null;

	let sortColumn = $state<SortColumn>('partNumber');
	let sortDirection = $state<SortDirection>('asc');

	function toggleSort(column: SortColumn) {
		if (sortColumn !== column) {
			sortColumn = column;
			sortDirection = 'asc';
		} else if (sortDirection === 'asc') {
			sortDirection = 'desc';
		} else if (sortDirection === 'desc') {
			sortDirection = null;
		} else {
			sortDirection = 'asc';
		}
	}

	function inRange(value: number | null, min: string, max: string): boolean {
		const v = value ?? 0;
		if (min && v < Number(min)) return false;
		if (max && v > Number(max)) return false;
		return true;
	}

	let filteredItems = $derived.by(() => {
		let items = data.items;

		// Category filter (from dropdown)
		if (selectedCategory !== 'all') {
			items = items.filter((i) => i.category === selectedCategory);
		}

		// Text search
		if (searchQuery) {
			const query = searchQuery.toLowerCase();
			items = items.filter(
				(i) =>
					i.partNumber.toLowerCase().includes(query) ||
					i.name.toLowerCase().includes(query) ||
					i.supplier?.toLowerCase().includes(query)
			);
		}

		// Classification multi-select
		if (selectedClassifications.size > 0) {
			items = items.filter((i) => i.category && selectedClassifications.has(i.category));
		}

		// Manufacturer text search
		if (manufacturerSearch) {
			const mfr = manufacturerSearch.toLowerCase();
			items = items.filter((i) => i.manufacturer?.toLowerCase().includes(mfr));
		}

		// Numeric range filters
		if (invMin || invMax) items = items.filter((i) => inRange(i.inventoryCount, invMin, invMax));
		if (costMin || costMax) items = items.filter((i) => inRange(i.unitCost, costMin, costMax));
		if (valMin || valMax) items = items.filter((i) => inRange(i.totalValue, valMin, valMax));
		if (ltMin || ltMax) items = items.filter((i) => inRange(i.leadTimeDays, ltMin, ltMax));

		// Sorting
		if (sortDirection) {
			const dir = sortDirection === 'asc' ? 1 : -1;
			items = [...items].sort((a, b) => {
				const av = a[sortColumn];
				const bv = b[sortColumn];
				if (av == null && bv == null) return 0;
				if (av == null) return 1;
				if (bv == null) return -1;
				if (typeof av === 'string' && typeof bv === 'string') return av.localeCompare(bv) * dir;
				return ((av as number) - (bv as number)) * dir;
			});
		}

		return items;
	});

	function toggleClassification(cls: string) {
		if (selectedClassifications.has(cls)) {
			selectedClassifications.delete(cls);
		} else {
			selectedClassifications.add(cls);
		}
	}

	function formatCurrency(value: number | null): string {
		if (value === null || value === undefined) return '—';
		if (isNaN(value)) return '—';
		return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
	}

	// Withdraw modal state
	let withdrawModal = $state<{ id: string; partNumber: string; name: string; stock: number } | null>(null);
	let withdrawQty = $state<number | null>(null);
	let withdrawReason = $state('');
	let withdrawing = $state(false);

	function openWithdraw(part: { id: string; partNumber: string; name: string; inventoryCount?: number; stock?: number }) {
		withdrawModal = { id: part.id, partNumber: part.partNumber, name: part.name, stock: part.stock ?? part.inventoryCount ?? 0 };
		withdrawQty = null;
		withdrawReason = '';
	}

	function formatDate(date: Date | string | null): string {
		if (!date) return '—';
		return new Date(date).toLocaleDateString();
	}
</script>

<div class="space-y-6">
	<!-- Tab Switcher -->
	<div class="flex items-center gap-1 border-b border-[var(--color-tron-border)]">
		<button
			class="px-4 py-2 text-sm font-medium transition-colors {activeTab === 'spu' ? 'border-b-2 border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : 'text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]'}"
			onclick={() => switchTab('spu')}
		>
			SPU Parts
		</button>
		<button
			class="px-4 py-2 text-sm font-medium transition-colors {activeTab === 'used' ? 'border-b-2 border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : 'text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]'}"
			onclick={() => switchTab('used')}
		>
			Used SPU Parts
			<span class="ml-1 text-xs">({data.usedParts?.length ?? 0})</span>
		</button>
		<button
			class="px-4 py-2 text-sm font-medium transition-colors {activeTab === 'cartridge' ? 'border-b-2 border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : 'text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]'}"
			onclick={() => switchTab('cartridge')}
		>
			Cartridge Parts
			{#if data.cartridgeBomSummary}
				<span class="ml-1 text-xs">({data.cartridgeBomSummary.totalParts})</span>
			{/if}
		</button>
		<button
			class="px-4 py-2 text-sm font-medium transition-colors {activeTab === 'scanned' ? 'border-b-2 border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]' : 'text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]'}"
			onclick={() => switchTab('scanned')}
		>
			Scanned Inventory
			<span class="ml-1 text-xs">({data.scannedItems?.length ?? 0})</span>
		</button>
		<a
			href="/parts/accession"
			class="ml-auto inline-flex items-center gap-1 rounded-md border border-[var(--color-tron-cyan)]/40 bg-[var(--color-tron-cyan)]/10 px-3 py-1.5 text-xs font-semibold text-[var(--color-tron-cyan)] transition-colors hover:bg-[var(--color-tron-cyan)]/20"
		>+ ROG</a>
	</div>

	{#if activeTab === 'spu'}
	<div class="flex items-center justify-between">
		<div>
			<h2 class="tron-text-primary font-mono text-2xl font-bold">SPU Parts</h2>
			<p class="tron-text-muted">Bill of Materials — maintained in BIMS</p>
		</div>
		<div class="flex items-center gap-2">
			<button
				class="tron-button"
				onclick={() => { subCreateOpen = !subCreateOpen; if (subCreateOpen) spuAddOpen = false; }}
			>
				{subCreateOpen ? 'Cancel' : '⊞ Create Subassembly'}
			</button>
			<button
				class="tron-button"
				onclick={() => { spuAddOpen = !spuAddOpen; if (spuAddOpen) subCreateOpen = false; }}
			>
				{spuAddOpen ? 'Cancel' : '+ Add Part'}
			</button>
		</div>
	</div>

	{#if form?.error}
		<div class="rounded border border-[var(--color-tron-red)] bg-[rgba(255,51,102,0.1)] p-3">
			<p class="text-sm text-[var(--color-tron-red)]">{form.error}</p>
		</div>
	{/if}

	{#if form?.success}
		<div class="rounded border border-[var(--color-tron-green)] bg-[rgba(0,255,136,0.1)] p-3">
			<p class="text-sm text-[var(--color-tron-green)]">{form.message}</p>
		</div>
	{/if}

	{#if subCreateOpen}
		<TronCard>
			<h3 class="tron-text-primary mb-4 text-lg font-semibold">Create Subassembly</h3>
			<p class="tron-text-muted mb-4 text-sm">
				A subassembly is a grouping of existing parts with its own count. Loose part counts are
				never double-reported — parts inside builds show as "tied up in subassemblies".
			</p>
			<form method="POST" action="?/createSubassembly" use:enhance={() => {
				return async ({ result, update }) => {
					await update();
					if (result.type === 'success') { subCreateOpen = false; subComponents = []; }
				};
			}}>
				<input type="hidden" name="components" value={JSON.stringify(subComponents.map((c) => ({ id: c.id, quantity: c.quantity })))} />
				<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
					<div>
						<label for="sub-pn" class="tron-text-muted mb-1 block text-xs uppercase">Part Number *</label>
						<div class="flex gap-2">
							<input id="sub-pn" name="partNumber" required class="tron-input w-full" bind:value={subNewPartNumber} placeholder={data.nextPartNumbers.subassembly} />
							<button
								type="button"
								class="tron-button whitespace-nowrap text-xs"
								onclick={() => (subNewPartNumber = data.nextPartNumbers.subassembly)}
								title="Next number in the SBA-SPU line"
							>
								⚡ {data.nextPartNumbers.subassembly}
							</button>
						</div>
					</div>
					<div>
						<label for="sub-name" class="tron-text-muted mb-1 block text-xs uppercase">Name *</label>
						<input id="sub-name" name="name" required class="tron-input w-full" />
					</div>
					<div>
						<label for="sub-cat" class="tron-text-muted mb-1 block text-xs uppercase">Classification</label>
						<input id="sub-cat" name="category" value="Subassembly" class="tron-input w-full" />
					</div>
				</div>
				<div class="mt-4">
					<label for="sub-desc" class="tron-text-muted mb-1 block text-xs uppercase">Description</label>
					<input id="sub-desc" name="description" class="tron-input w-full" />
				</div>

				<div class="mt-4 border-t border-[var(--color-tron-border)] pt-4">
					<span class="tron-text-muted mb-2 block text-xs uppercase">Component Parts</span>
					<div class="flex flex-wrap items-end gap-2">
						<select bind:value={subPickId} class="tron-select" style="min-width: 280px;">
							<option value="">Pick a part…</option>
							{#each data.subassemblyChildCandidates as c (c.id)}
								{#if !subComponents.some((sc) => sc.id === c.id)}
									<option value={c.id}>{c.partNumber} — {c.name}</option>
								{/if}
							{/each}
						</select>
						<input type="number" min="1" bind:value={subPickQty} class="tron-input" style="width: 80px;" title="Quantity" />
						<button type="button" class="tron-button" onclick={addSubComponent} disabled={!subPickId}>Add</button>
					</div>
					{#if subComponents.length > 0}
						<ul class="mt-3 space-y-1">
							{#each subComponents as c (c.id)}
								<li class="flex items-center gap-3 text-sm">
									<span class="font-mono text-[var(--color-tron-cyan)]">{c.quantity}×</span>
									<span class="font-mono">{c.partNumber}</span>
									<span class="tron-text-muted">{c.name}</span>
									<button type="button" class="tron-text-muted text-xs hover:text-[var(--color-tron-red)]" onclick={() => (subComponents = subComponents.filter((x) => x.id !== c.id))}>remove</button>
								</li>
							{/each}
						</ul>
					{:else}
						<p class="tron-text-muted mt-2 text-sm">No components yet — add at least one.</p>
					{/if}
				</div>
				<div class="mt-4">
					<TronButton type="submit" disabled={subComponents.length === 0}>Create Subassembly</TronButton>
				</div>
			</form>
		</TronCard>
	{/if}

	{#if spuAddOpen}
		<TronCard>
			<h3 class="tron-text-primary mb-4 text-lg font-semibold">Add SPU Part</h3>
			<form method="POST" action="?/create" use:enhance={() => {
				return async ({ update }) => {
					await update();
					spuAddOpen = false;
				};
			}}>
				<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
					<div>
						<label for="sp-pn" class="tron-text-muted mb-1 block text-xs uppercase">Part Number *</label>
						<div class="flex gap-2">
							<input id="sp-pn" name="partNumber" required class="tron-input w-full" bind:value={spuNewPartNumber} placeholder={data.nextPartNumbers.part} />
							<button
								type="button"
								class="tron-button whitespace-nowrap text-xs"
								onclick={() => (spuNewPartNumber = data.nextPartNumbers.part)}
								title="Next number in the PT-SPU line"
							>
								⚡ {data.nextPartNumbers.part}
							</button>
						</div>
					</div>
					<div>
						<label for="sp-name" class="tron-text-muted mb-1 block text-xs uppercase">Name *</label>
						<input id="sp-name" name="name" required class="tron-input w-full" />
					</div>
					<div>
						<label for="sp-cat" class="tron-text-muted mb-1 block text-xs uppercase">Classification</label>
						<select id="sp-cat" name="category" class="tron-input w-full">
							<option value=""></option>
							{#each SPU_PART_CLASSIFICATIONS as c (c)}<option value={c}>{c}</option>{/each}
						</select>
					</div>
					<div>
						<label for="sp-cost" class="tron-text-muted mb-1 block text-xs uppercase">Unit Cost ($)</label>
						<input id="sp-cost" name="unitCost" type="text" inputmode="decimal" class="tron-input w-full" placeholder="0.00" />
					</div>
					<div>
						<label for="sp-uom" class="tron-text-muted mb-1 block text-xs uppercase">Unit of Measure</label>
						<input id="sp-uom" name="unit" value="ea" class="tron-input w-full" />
					</div>
					<div>
						<label for="sp-rop" class="tron-text-muted mb-1 block text-xs uppercase">Reorder Point</label>
						<input id="sp-rop" name="reorderPoint" type="number" class="tron-input w-full" />
					</div>
				</div>
				<div class="mt-4">
					<label for="sp-desc" class="tron-text-muted mb-1 block text-xs uppercase">Description</label>
					<input id="sp-desc" name="description" class="tron-input w-full" />
				</div>
				<div class="mt-4">
					<TronButton type="submit">Create Part</TronButton>
				</div>
			</form>
		</TronCard>
	{/if}

	<!-- Stats Cards -->
	<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
		<TronCard>
			<div class="text-center">
				<div class="tron-text-primary font-mono text-3xl font-bold">{data.stats.total}</div>
				<div class="tron-text-muted text-sm">Total Parts</div>
			</div>
		</TronCard>
		<TronCard>
			<div class="text-center">
				<div class="tron-text-primary font-mono text-3xl font-bold">{data.stats.categories}</div>
				<div class="tron-text-muted text-sm">Classifications</div>
			</div>
		</TronCard>
		<TronCard>
			<div class="text-center">
				<div class="font-mono text-3xl font-bold text-[var(--color-tron-cyan)]">
					{formatCurrency(data.stats.totalInventoryValue)}
				</div>
				<div class="tron-text-muted text-sm">Total Inventory Value</div>
			</div>
		</TronCard>
		<TronCard>
			<button
				class="w-full text-center"
				onclick={() => data.stats.lowStockCount > 0 && (lowStockOpen = !lowStockOpen)}
				class:cursor-pointer={data.stats.lowStockCount > 0}
				class:cursor-default={data.stats.lowStockCount === 0}
			>
				<div
					class="font-mono text-3xl font-bold {data.stats.lowStockCount > 0
						? 'text-[var(--color-tron-orange)]'
						: 'text-[var(--color-tron-green)]'}"
				>
					{data.stats.lowStockCount}
				</div>
				<div class="tron-text-muted inline-flex items-center gap-1 text-sm">
					Low Stock
					{#if data.stats.lowStockCount > 0}
						<svg
							class="h-3 w-3 transition-transform {lowStockOpen ? 'rotate-180' : ''}"
							fill="none"
							viewBox="0 0 24 24"
							stroke="currentColor"
						>
							<path
								stroke-linecap="round"
								stroke-linejoin="round"
								stroke-width="2"
								d="M19 9l-7 7-7-7"
							/>
						</svg>
					{/if}
				</div>
			</button>
			{#if lowStockOpen && data.lowStockItems.length > 0}
				<div class="mt-3 border-t border-[var(--color-tron-border)] pt-3">
					<div class="max-h-48 space-y-2 overflow-y-auto">
						{#each data.lowStockItems as item (item.id)}
							<div
								class="flex items-center justify-between rounded bg-[var(--color-tron-bg-primary)] px-2 py-1.5 text-xs"
							>
								<div class="min-w-0 flex-1">
									<button
										type="button"
										class="font-mono text-[var(--color-tron-cyan)] hover:underline cursor-pointer"
										onclick={() => openWithdraw(item)}
									>{item.partNumber}</button>
									<div class="tron-text-muted truncate">{item.name}</div>
								</div>
								<div class="ml-2 text-right font-mono">
									<span
										class={item.inventoryCount === 0
											? 'text-[var(--color-tron-red)]'
											: 'text-[var(--color-tron-orange)]'}>{item.inventoryCount}</span
									>
									<span class="tron-text-muted">/ {item.minimumStockLevel}</span>
								</div>
							</div>
						{/each}
					</div>
				</div>
			{/if}
		</TronCard>
	</div>

	<!-- Low Inventory Panel (collapsible) -->
	{#if data.lowestInventory && data.lowestInventory.length > 0}
	<TronCard>
		<button
			type="button"
			class="flex w-full items-center justify-between"
			onclick={() => (lowInventoryOpen = !lowInventoryOpen)}
		>
			<h3 class="tron-text-primary text-lg font-medium">⚠️ Low Inventory</h3>
			<svg
				class="h-4 w-4 text-[var(--color-tron-cyan)] transition-transform {lowInventoryOpen ? 'rotate-180' : ''}"
				fill="none" viewBox="0 0 24 24" stroke="currentColor"
			>
				<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
			</svg>
		</button>

		{#if lowInventoryOpen}
			<!-- Sub-tabs -->
			<div class="mt-3 flex gap-1 border-b border-[var(--color-tron-border)]">
				<button
					class="px-3 py-1.5 text-xs font-medium transition-colors {lowInvTab === 'zero' ? 'border-b-2 border-[var(--color-tron-red)] text-[var(--color-tron-red)]' : 'tron-text-muted hover:text-[var(--color-tron-text)]'}"
					onclick={() => (lowInvTab = 'zero')}
				>
					Zero & Negative ({zeroItems.length})
				</button>
				<button
					class="px-3 py-1.5 text-xs font-medium transition-colors {lowInvTab === 'low' ? 'border-b-2 border-[var(--color-tron-orange)] text-[var(--color-tron-orange)]' : 'tron-text-muted hover:text-[var(--color-tron-text)]'}"
					onclick={() => (lowInvTab = 'low')}
				>
					Low Stock ({lowItems.length})
				</button>
			</div>

			<div class="mt-3 overflow-x-auto">
				{#if (lowInvTab === 'zero' ? zeroItems : lowItems).length > 0}
				{@const displayItems = lowInvTab === 'zero' ? zeroItems : lowItems}
					<table class="tron-table w-full text-sm">
						<thead>
							<tr>
								<th class="text-left">Part #</th>
								<th class="text-left">Name</th>
								<th class="text-right">Inventory</th>
								<th class="text-right">Lead Time (days)</th>
							</tr>
						</thead>
						<tbody>
							{#each displayItems as item (item.id)}
								<tr>
									<td>
										<a href="/parts/{item.id}" class="font-mono text-[var(--color-tron-cyan)] hover:underline">
											{item.partNumber ?? '—'}
										</a>
									</td>
									<td class="tron-text-muted">{item.name}</td>
									<td class="text-right font-mono">
										<span class={item.inventoryCount <= 0 ? 'text-[var(--color-tron-red)]' : ''}>
											{item.inventoryCount}
										</span>
										{#if item.inventorySource === 'box_estimate'}
											<span class="ml-1 text-[10px] px-1 py-0.5 rounded bg-yellow-900/50 text-yellow-400" title="From Box spreadsheet — not yet verified by scanning">BOX</span>
										{:else}
											<span class="ml-1 text-[10px] px-1 py-0.5 rounded bg-green-900/50 text-green-400" title="Verified via barcode scanning">✓</span>
										{/if}
									</td>
									<td class="text-right font-mono tron-text-muted">
										{item.leadTimeDays ?? '—'}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				{:else}
					<p class="tron-text-muted py-4 text-center text-sm">
						{lowInvTab === 'zero' ? 'No items at zero or negative inventory.' : 'No low stock items.'}
					</p>
				{/if}
			</div>
		{/if}
	</TronCard>
	{/if}

	<!-- Filters -->
	<TronCard>
		<div class="flex flex-wrap items-center gap-4">
			<div class="flex-1">
				<input
					type="search"
					placeholder="Search by part number, name, or supplier..."
					bind:value={searchQuery}
					class="tron-input w-full"
				/>
			</div>
			<div>
				<select
					bind:value={selectedCategory}
					class="tron-input rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-3 py-2 text-[var(--color-tron-text-primary)]"
				>
					<option value="all">All Classifications</option>
					{#each data.categories as category (category)}
						<option value={category}>{category}</option>
					{/each}
				</select>
			</div>
			<button
				class="inline-flex items-center gap-1.5 rounded border px-3 py-2 text-sm {activeFilterCount >
				0
					? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]'
					: 'border-[var(--color-tron-border)] text-[var(--color-tron-text-primary)]'} bg-[var(--color-tron-bg-secondary)] hover:border-[var(--color-tron-cyan)]"
				onclick={() => (filtersOpen = !filtersOpen)}
			>
				<svg class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
					<path
						stroke-linecap="round"
						stroke-linejoin="round"
						stroke-width="2"
						d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z"
					/>
				</svg>
				Filters
				{#if activeFilterCount > 0}
					<span
						class="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--color-tron-cyan)] px-1 font-mono text-xs text-black"
					>
						{activeFilterCount}
					</span>
				{/if}
			</button>
			{#if activeFilterCount > 0}
				<button
					class="text-sm text-[var(--color-tron-red)] hover:underline"
					onclick={clearAllFilters}
				>
					Clear All
				</button>
			{/if}
			<!-- eslint-disable svelte/no-navigation-without-resolve -->
			<a
				href="/bom/settings"
				class="tron-text-muted text-sm hover:text-[var(--color-tron-cyan)]"
			>
				Box Settings
			</a>
			<!-- eslint-enable svelte/no-navigation-without-resolve -->
		</div>

		{#if filtersOpen}
			<div class="mt-4 border-t border-[var(--color-tron-border)] pt-4">
				<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
					<!-- Inventory Range -->
					<div>
						<label
							for="filter-inv-min"
							class="tron-text-muted mb-1 block text-xs font-medium tracking-wider uppercase"
							>Inventory</label
						>
						<div class="flex items-center gap-2">
							<input
								id="filter-inv-min"
								type="number"
								placeholder="Min"
								bind:value={invMin}
								class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 font-mono text-sm text-[var(--color-tron-text-primary)]"
							/>
							<span class="tron-text-muted">—</span>
							<input
								type="number"
								placeholder="Max"
								bind:value={invMax}
								aria-label="Inventory max"
								class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 font-mono text-sm text-[var(--color-tron-text-primary)]"
							/>
						</div>
					</div>

					<!-- Unit Cost Range -->
					<div>
						<label
							for="filter-cost-min"
							class="tron-text-muted mb-1 block text-xs font-medium tracking-wider uppercase"
							>Unit Cost ($)</label
						>
						<div class="flex items-center gap-2">
							<input
								id="filter-cost-min"
								type="number"
								step="0.01"
								placeholder="Min"
								bind:value={costMin}
								class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 font-mono text-sm text-[var(--color-tron-text-primary)]"
							/>
							<span class="tron-text-muted">—</span>
							<input
								type="number"
								step="0.01"
								placeholder="Max"
								bind:value={costMax}
								aria-label="Unit cost max"
								class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 font-mono text-sm text-[var(--color-tron-text-primary)]"
							/>
						</div>
					</div>

					<!-- Total Value Range -->
					<div>
						<label
							for="filter-val-min"
							class="tron-text-muted mb-1 block text-xs font-medium tracking-wider uppercase"
							>Total Value ($)</label
						>
						<div class="flex items-center gap-2">
							<input
								id="filter-val-min"
								type="number"
								step="0.01"
								placeholder="Min"
								bind:value={valMin}
								class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 font-mono text-sm text-[var(--color-tron-text-primary)]"
							/>
							<span class="tron-text-muted">—</span>
							<input
								type="number"
								step="0.01"
								placeholder="Max"
								bind:value={valMax}
								aria-label="Total value max"
								class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 font-mono text-sm text-[var(--color-tron-text-primary)]"
							/>
						</div>
					</div>

					<!-- Lead Time Range -->
					<div>
						<label
							for="filter-lt-min"
							class="tron-text-muted mb-1 block text-xs font-medium tracking-wider uppercase"
							>Lead Time (days)</label
						>
						<div class="flex items-center gap-2">
							<input
								id="filter-lt-min"
								type="number"
								placeholder="Min"
								bind:value={ltMin}
								class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 font-mono text-sm text-[var(--color-tron-text-primary)]"
							/>
							<span class="tron-text-muted">—</span>
							<input
								type="number"
								placeholder="Max"
								bind:value={ltMax}
								aria-label="Lead time max"
								class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 font-mono text-sm text-[var(--color-tron-text-primary)]"
							/>
						</div>
					</div>

					<!-- Classification Multi-Select -->
					<fieldset>
						<legend class="tron-text-muted mb-1 block text-xs font-medium tracking-wider uppercase"
							>Classification</legend
						>
						<div
							class="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-2"
						>
							{#each classifications as cls (cls)}
								<button
									class="rounded px-2 py-0.5 text-xs transition-colors {selectedClassifications.has(
										cls
									)
										? 'bg-[var(--color-tron-cyan)] text-black'
										: 'bg-[var(--color-tron-bg-primary)] text-[var(--color-tron-text-primary)] hover:bg-[color-mix(in_srgb,var(--color-tron-cyan)_20%,transparent)]'}"
									onclick={() => toggleClassification(cls)}
								>
									{cls}
								</button>
							{:else}
								<span class="tron-text-muted text-xs">No classifications</span>
							{/each}
						</div>
					</fieldset>

					<!-- Manufacturer Search -->
					<div>
						<label
							for="filter-mfr"
							class="tron-text-muted mb-1 block text-xs font-medium tracking-wider uppercase"
							>Manufacturer</label
						>
						<input
							id="filter-mfr"
							type="text"
							placeholder="Search manufacturers..."
							bind:value={manufacturerSearch}
							list="manufacturer-options"
							class="tron-input w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1.5 text-sm text-[var(--color-tron-text-primary)]"
						/>
						<datalist id="manufacturer-options">
							{#each manufacturers as mfr (mfr)}
								<option value={mfr}></option>
							{/each}
						</datalist>
					</div>
				</div>
			</div>
		{/if}
	</TronCard>

	<!-- Result Count -->
	{#if activeFilterCount > 0 || searchQuery || selectedCategory !== 'all'}
		<p class="tron-text-muted text-sm">
			Showing {filteredItems.length} of {data.items.length} parts
		</p>
	{/if}

	<!-- Parts Table -->
	<TronCard>
		<div class="overflow-x-auto">
			<table class="tron-table">
				<thead>
					<tr>
						{#each [{ key: 'name', label: 'Name' }, { key: 'partNumber', label: 'Part #' }, { key: 'category', label: 'Classification' }, { key: null, label: 'Manufacturer' }, { key: 'quantityPerUnit', label: 'Qty/Unit' }, { key: 'inventoryCount', label: 'Inventory' }, { key: 'unitCost', label: 'Unit Cost' }, { key: 'totalValue', label: 'Total Value' }, { key: 'leadTimeDays', label: 'Lead Time' }, { key: null, label: 'Actions' }] as col (col.label)}
							{#if col.key}
								<th
									class="cursor-pointer select-none hover:text-[var(--color-tron-cyan)]"
									onclick={() => toggleSort(col.key as SortColumn)}
								>
									<span class="inline-flex items-center gap-1">
										{col.label}
										{#if sortColumn === col.key && sortDirection}
											<svg
												class="h-3 w-3 text-[var(--color-tron-cyan)]"
												fill="currentColor"
												viewBox="0 0 20 20"
											>
												{#if sortDirection === 'asc'}
													<path
														d="M5.293 9.707a1 1 0 010-1.414l4-4a1 1 0 011.414 0l4 4a1 1 0 01-1.414 1.414L10 6.414l-3.293 3.293a1 1 0 01-1.414 0z"
													/>
												{:else}
													<path
														d="M14.707 10.293a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 111.414-1.414L10 13.586l3.293-3.293a1 1 0 011.414 0z"
													/>
												{/if}
											</svg>
										{/if}
									</span>
								</th>
							{:else}
								<th>{col.label}</th>
							{/if}
						{/each}
					</tr>
				</thead>
				<tbody>
					{#each filteredItems as item (item.id)}
						{@const isLow = (item.inventoryCount ?? 0) <= item.minimumStockLevel}
						<tr>
							<td>
								{item.name}
								{#if item.isSubassembly}
									<button
										type="button"
										class="ml-1 rounded bg-[var(--color-tron-cyan)]/15 px-1.5 py-0.5 text-[10px] font-bold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/30"
										onclick={() => (expandedSub = expandedSub === item.id ? null : item.id)}
										title="Subassembly — click for components and build controls"
									>
										SUB {expandedSub === item.id ? '▴' : '▾'}
									</button>
								{/if}
							</td>
							<td><button type="button" class="font-mono text-[var(--color-tron-cyan)] hover:underline cursor-pointer" onclick={() => openWithdraw(item)}>{item.partNumber}</button></td>
							<td>
								{#if item.category}
									<TronBadge variant="neutral">{item.category}</TronBadge>
								{:else}
									<span class="tron-text-muted">—</span>
								{/if}
							</td>
							<td>{item.supplier || '—'}</td>
							<td class="font-mono">{item.quantityPerUnit}</td>
							<td class="font-mono">
								{#if isLow}
									<span class="text-[var(--color-tron-orange)]">{item.inventoryCount ?? 0}</span>
								{:else}
									{item.inventoryCount ?? 0}
								{/if}
								{#if item.inventorySource === 'box_estimate' && !item.isSubassembly}
									<span class="ml-1 text-[10px] px-1 py-0.5 rounded bg-yellow-900/50 text-yellow-400" title="From Box spreadsheet — not yet verified by scanning">BOX</span>
								{:else if !item.isSubassembly}
									<span class="ml-1 text-[10px] px-1 py-0.5 rounded bg-green-900/50 text-green-400" title="Verified via barcode scanning">✓</span>
								{/if}
								{#if item.tiedUpInSubs > 0}
									<div class="text-[10px] text-[var(--color-tron-cyan)]/70" title="Held inside built subassemblies — not counted in the loose inventory number above">
										+{item.tiedUpInSubs} in subs
									</div>
								{/if}
							</td>
							<td class="font-mono">{formatCurrency(item.unitCost)}</td>
							<td class="font-mono">{formatCurrency(item.totalValue)}</td>
							<td class="font-mono">{item.leadTimeDays ? `${item.leadTimeDays}d` : '—'}</td>
							<td>
								<!-- eslint-disable svelte/no-navigation-without-resolve -->
								<a
									href="/parts/{item.id}"
									class="text-sm text-[var(--color-tron-cyan)] hover:underline"
								>
									View Details
								</a>
								<!-- eslint-enable svelte/no-navigation-without-resolve -->
							</td>
						</tr>
						{#if item.isSubassembly && expandedSub === item.id}
							<tr>
								<td colspan="10" class="bg-[var(--color-tron-bg-secondary)]/40 px-4 py-3">
									<div class="flex flex-wrap items-start gap-8">
										<div>
											<span class="tron-text-muted mb-1 block text-xs uppercase">Components (each build uses)</span>
											<ul class="space-y-0.5 text-sm">
												{#each item.components as c (c.partDefinitionId)}
													<li>
														<span class="font-mono text-[var(--color-tron-cyan)]">{c.quantity}×</span>
														<span class="font-mono">{c.partNumber}</span>
														<span class="tron-text-muted">{c.name}</span>
													</li>
												{/each}
											</ul>
										</div>
										<div>
											<span class="tron-text-muted mb-1 block text-xs uppercase">Adjust builds</span>
											<div class="flex flex-wrap items-center gap-2">
												<input type="number" min="1" bind:value={buildQty} class="tron-input" style="width: 70px;" title="Quantity" />
												<form method="POST" action="?/buildSubassembly" use:enhance>
													<input type="hidden" name="subId" value={item.id} />
													<input type="hidden" name="qty" value={buildQty} />
													<input type="hidden" name="mode" value="denovo" />
													<button type="submit" class="tron-button text-xs" title="Increment the subassembly count without touching loose part counts (parts never inducted)">+ De novo</button>
												</form>
												<form method="POST" action="?/buildSubassembly" use:enhance>
													<input type="hidden" name="subId" value={item.id} />
													<input type="hidden" name="qty" value={buildQty} />
													<input type="hidden" name="mode" value="stock" />
													<button type="submit" class="tron-button text-xs" title="Increment the subassembly count AND deduct the components from loose inventory">+ From stock</button>
												</form>
												<form method="POST" action="?/unbuildSubassembly" use:enhance>
													<input type="hidden" name="subId" value={item.id} />
													<input type="hidden" name="qty" value={buildQty} />
													<input type="hidden" name="mode" value="return" />
													<button type="submit" class="tron-button text-xs" title="Decrement and return the components to loose inventory">− Disassemble</button>
												</form>
												<form method="POST" action="?/unbuildSubassembly" use:enhance>
													<input type="hidden" name="subId" value={item.id} />
													<input type="hidden" name="qty" value={buildQty} />
													<input type="hidden" name="mode" value="discard" />
													<button type="submit" class="tron-button text-xs" title="Decrement without returning parts (scrapped/lost)">− No return</button>
												</form>
											</div>
										</div>
									</div>
								</td>
							</tr>
						{/if}
					{:else}
						<tr>
							<td colspan="10" class="tron-text-muted py-8 text-center">
								{#if searchQuery || selectedCategory !== 'all' || activeFilterCount > 0}
									No parts match your filters.
								{:else}
									No parts yet. Use "Add Part" to create one.
								{/if}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</TronCard>
	{:else if activeTab === 'used'}
	<!-- Used SPU Parts Tab (SPU-INV-09) -->
	<div class="flex items-center justify-between">
		<div>
			<h2 class="tron-text-primary font-mono text-2xl font-bold">Used SPU Parts</h2>
			<p class="tron-text-muted">Pulled electronics that are probably good but not pristine — tracked separately from new stock</p>
		</div>
		<button class="tron-button" onclick={() => (usedAddOpen = !usedAddOpen)}>
			{usedAddOpen ? 'Cancel' : '+ Used Part'}
		</button>
	</div>

	{#if form?.error}
		<div class="rounded border border-[var(--color-tron-red)] bg-[rgba(255,51,102,0.1)] p-3">
			<p class="text-sm text-[var(--color-tron-red)]">{form.error}</p>
		</div>
	{/if}
	{#if form?.success && form?.message}
		<div class="rounded border border-[var(--color-tron-green)] bg-[rgba(0,255,136,0.1)] p-3">
			<p class="text-sm text-[var(--color-tron-green)]">{form.message}</p>
		</div>
	{/if}

	{#if usedAddOpen}
		<TronCard>
			<h3 class="tron-text-primary mb-4 text-lg font-semibold">Create Used Variant</h3>
			<p class="tron-text-muted mb-4 text-sm">
				Pick an existing part (subassemblies included). The variant starts at count 0 — the
				pristine part's count is never touched.
			</p>
			<form method="POST" action="?/createUsedVariant" use:enhance={() => {
				return async ({ result, update }) => {
					await update();
					if (result.type === 'success') usedAddOpen = false;
				};
			}} class="flex flex-wrap items-end gap-3">
				<div>
					<label for="uv-base" class="tron-text-muted mb-1 block text-xs uppercase">Base Part *</label>
					<select id="uv-base" name="basePartId" required class="tron-select" style="min-width: 320px;">
						<option value="">Pick a part…</option>
						{#each data.usedVariantCandidates as c (c.id)}
							<option value={c.id}>{c.partNumber} — {c.name}</option>
						{/each}
					</select>
				</div>
				<TronButton type="submit">Create Variant</TronButton>
			</form>
		</TronCard>
	{/if}

	<TronCard>
		<div class="overflow-x-auto">
			<table class="tron-table">
				<thead>
					<tr>
						<th>Part #</th>
						<th>Name</th>
						<th>Base Part</th>
						<th>Classification</th>
						<th>Count</th>
						<th>Adjust</th>
					</tr>
				</thead>
				<tbody>
					{#each data.usedParts as p (p.id)}
						<tr>
							<td class="font-mono text-[var(--color-tron-cyan)]">
								{p.partNumber}
								{#if p.isSubassembly}
									<span class="ml-1 rounded bg-[var(--color-tron-cyan)]/15 px-1.5 py-0.5 text-[10px] font-bold text-[var(--color-tron-cyan)]">SUB</span>
								{/if}
							</td>
							<td>{p.name}</td>
							<td class="font-mono text-xs">{p.basePartNumber}</td>
							<td>
								{#if p.category}
									<TronBadge variant="neutral">{p.category}</TronBadge>
								{:else}
									<span class="tron-text-muted">—</span>
								{/if}
							</td>
							<td class="font-mono text-lg">{p.inventoryCount}</td>
							<td>
								<div class="flex items-center gap-1">
									<form method="POST" action="?/adjustUsedCount" use:enhance>
										<input type="hidden" name="partId" value={p.id} />
										<input type="hidden" name="delta" value="-1" />
										<button type="submit" class="tron-button px-3 text-sm" disabled={p.inventoryCount <= 0}>−</button>
									</form>
									<form method="POST" action="?/adjustUsedCount" use:enhance>
										<input type="hidden" name="partId" value={p.id} />
										<input type="hidden" name="delta" value="1" />
										<button type="submit" class="tron-button px-3 text-sm">+</button>
									</form>
								</div>
							</td>
						</tr>
					{:else}
						<tr>
							<td colspan="6" class="tron-text-muted py-8 text-center">
								No used parts yet. Use "+ Used Part" to create a variant of an existing part.
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</TronCard>
	{:else}
	<!-- Cartridge Parts Tab -->
	<div class="flex items-center justify-between">
		<div>
			<h2 class="tron-text-primary font-mono text-2xl font-bold">Cartridge Parts</h2>
			<p class="tron-text-muted">Cartridge manufacturing BOM — manually managed</p>
		</div>
		<button
			class="tron-button"
			onclick={() => (cartAddOpen = !cartAddOpen)}
		>
			{cartAddOpen ? 'Cancel' : '+ Add Part'}
		</button>
	</div>

	{#if form?.error}
		<div class="rounded border border-[var(--color-tron-red)] bg-[rgba(255,51,102,0.1)] p-3">
			<p class="text-sm text-[var(--color-tron-red)]">{form.error}</p>
		</div>
	{/if}

	{#if cartAddOpen}
		<TronCard>
			<h3 class="tron-text-primary mb-4 text-lg font-semibold">Add Cartridge Part</h3>
			<form method="POST" action="?/createCartridgePart" use:enhance={() => {
				return async ({ update }) => {
					await update();
					cartAddOpen = false;
				};
			}}>
				<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
					<div>
						<label for="cp-pn" class="tron-text-muted mb-1 block text-xs uppercase">Part Number *</label>
						<input id="cp-pn" name="partNumber" required class="tron-input w-full" />
					</div>
					<div>
						<label for="cp-name" class="tron-text-muted mb-1 block text-xs uppercase">Name *</label>
						<input id="cp-name" name="name" required class="tron-input w-full" />
					</div>
					<div>
						<label for="cp-cat" class="tron-text-muted mb-1 block text-xs uppercase">Category</label>
						<input id="cp-cat" name="category" list="cp-cat-options" class="tron-input w-full" />
						<datalist id="cp-cat-options">
							{#each CARTRIDGE_PART_CATEGORIES as c (c)}<option value={c}></option>{/each}
						</datalist>
					</div>
					<div>
						<label for="cp-mfr" class="tron-text-muted mb-1 block text-xs uppercase">Manufacturer</label>
						<input id="cp-mfr" name="manufacturer" class="tron-input w-full" />
					</div>
					<div>
						<label for="cp-cost" class="tron-text-muted mb-1 block text-xs uppercase">Unit Cost ($)</label>
						<input id="cp-cost" name="unitCost" type="text" class="tron-input w-full" />
					</div>
					<div>
						<label for="cp-qty" class="tron-text-muted mb-1 block text-xs uppercase">Qty / Unit</label>
						<input id="cp-qty" name="quantityPerUnit" type="number" value="1" class="tron-input w-full" />
					</div>
					<div>
						<label for="cp-uom" class="tron-text-muted mb-1 block text-xs uppercase">Unit of Measure</label>
						<input id="cp-uom" name="unitOfMeasure" class="tron-input w-full" />
					</div>
					<div>
						<label for="cp-inv" class="tron-text-muted mb-1 block text-xs uppercase">Inventory Count</label>
						<input id="cp-inv" name="inventoryCount" type="number" class="tron-input w-full" />
					</div>
					<div>
						<label for="cp-min" class="tron-text-muted mb-1 block text-xs uppercase">Min Stock Level</label>
						<input id="cp-min" name="minimumStockLevel" type="number" value="0" class="tron-input w-full" />
					</div>
				</div>
				<div class="mt-4">
					<label for="cp-desc" class="tron-text-muted mb-1 block text-xs uppercase">Description</label>
					<input id="cp-desc" name="description" class="tron-input w-full" />
				</div>
				<div class="mt-4">
					<TronButton type="submit">Create Part</TronButton>
				</div>
			</form>
		</TronCard>
	{/if}

	<!-- Cartridge Stats -->
	{#if data.cartridgeBomSummary}
		<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
			<TronCard>
				<div class="text-center">
					<div class="tron-text-primary font-mono text-3xl font-bold">{data.cartridgeBomSummary.totalParts}</div>
					<div class="tron-text-muted text-sm">Total Parts</div>
				</div>
			</TronCard>
			<TronCard>
				<div class="text-center">
					<div class="font-mono text-3xl font-bold text-[var(--color-tron-cyan)]">
						{formatCurrency(data.cartridgeBomSummary.totalValue)}
					</div>
					<div class="tron-text-muted text-sm">Total Value</div>
				</div>
			</TronCard>
			<TronCard>
				<div class="text-center">
					<div class="tron-text-primary font-mono text-3xl font-bold">{data.cartridgeBomSummary.categories.length}</div>
					<div class="tron-text-muted text-sm">Categories</div>
				</div>
			</TronCard>
			<TronCard>
				<div class="text-center">
					<div class="font-mono text-3xl font-bold {data.cartridgeBomSummary.lowStockCount > 0 ? 'text-[var(--color-tron-orange)]' : 'text-[var(--color-tron-green)]'}">
						{data.cartridgeBomSummary.lowStockCount}
					</div>
					<div class="tron-text-muted text-sm">Low Stock</div>
				</div>
			</TronCard>
		</div>
	{/if}

	<!-- Cartridge Search -->
	<TronCard>
		<input
			type="search"
			placeholder="Search cartridge parts..."
			bind:value={cartSearchQuery}
			class="tron-input w-full"
		/>
	</TronCard>

	<!-- Cartridge Parts Table -->
	<TronCard>
		<div class="overflow-x-auto">
			<table class="tron-table">
				<thead>
					<tr>
						{#each [{ key: 'name', label: 'Name' }, { key: 'partNumber', label: 'Part #' }, { key: 'category', label: 'Category' }, { key: null, label: 'Manufacturer' }, { key: 'quantityPerUnit', label: 'Qty/Unit' }, { key: 'inventoryCount', label: 'Inventory' }, { key: 'unitCost', label: 'Unit Cost' }, { key: 'totalValue', label: 'Total Value' }, { key: null, label: 'Actions' }] as col (col.label)}
							{#if col.key}
								<th
									class="cursor-pointer select-none hover:text-[var(--color-tron-cyan)]"
									onclick={() => toggleCartSort(col.key as CartSortColumn)}
								>
									<span class="inline-flex items-center gap-1">
										{col.label}
										{#if cartSortColumn === col.key && cartSortDirection}
											<svg class="h-3 w-3 text-[var(--color-tron-cyan)]" fill="currentColor" viewBox="0 0 20 20">
												{#if cartSortDirection === 'asc'}
													<path d="M5.293 9.707a1 1 0 010-1.414l4-4a1 1 0 011.414 0l4 4a1 1 0 01-1.414 1.414L10 6.414l-3.293 3.293a1 1 0 01-1.414 0z" />
												{:else}
													<path d="M14.707 10.293a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 111.414-1.414L10 13.586l3.293-3.293a1 1 0 011.414 0z" />
												{/if}
											</svg>
										{/if}
									</span>
								</th>
							{:else}
								<th>{col.label}</th>
							{/if}
						{/each}
					</tr>
				</thead>
				<tbody>
					{#each filteredCartridgeParts as item (item.id)}
						<tr class="cursor-pointer hover:bg-white/5" onclick={() => window.location.href = `/parts/${item.id}`}>
							<td><a href="/parts/{item.id}" class="text-[var(--color-tron-cyan)] hover:underline">{item.name}</a></td>
							<td><button type="button" class="font-mono text-[var(--color-tron-cyan)] hover:underline cursor-pointer" onclick={(e) => { e.stopPropagation(); openWithdraw(item); }}>{item.partNumber}</button></td>
							<td>
								{#if item.category}
									<TronBadge variant="neutral">{item.category}</TronBadge>
								{:else}
									<span class="tron-text-muted">—</span>
								{/if}
							</td>
							<td>{item.manufacturer || '—'}</td>
							<td class="font-mono">{item.quantityPerUnit}</td>
							<td class="font-mono">
								{#if (item.inventoryCount ?? 0) <= item.minimumStockLevel}
									<span class="text-[var(--color-tron-orange)]">{item.inventoryCount ?? 0}</span>
								{:else}
									{item.inventoryCount ?? 0}
								{/if}
							</td>
							<td class="font-mono">{formatCurrency(item.unitCost)}</td>
							<td class="font-mono">{formatCurrency(item.totalValue)}</td>
							<td>
								<div class="flex gap-2">
									<form method="POST" action="?/deleteCartridgePart" use:enhance>
										<input type="hidden" name="id" value={item.id} />
										<button type="submit" class="text-xs text-[var(--color-tron-red)] hover:underline">Delete</button>
									</form>
								</div>
							</td>
						</tr>
					{:else}
						<tr>
							<td colspan="9" class="tron-text-muted py-8 text-center">
								{#if cartSearchQuery}
									No cartridge parts match your search.
								{:else}
									No cartridge parts yet. Click "Add Part" to get started.
								{/if}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</TronCard>
	{/if}

	{#if activeTab === 'scanned'}
	<TronCard>
		<div class="mb-4">
			<h3 class="text-sm font-semibold text-[var(--color-tron-text)]">Scanned Inventory (Transaction-Based)</h3>
			<p class="tron-text-muted text-xs mt-1">Only showing parts with barcode-scanned or logged transactions. Box-imported values are excluded.</p>
		</div>

		{#if data.scannedSummary}
		<div class="flex gap-6 mb-4 text-xs">
			<div><span class="tron-text-muted">Parts tracked:</span> <span class="font-mono text-[var(--color-tron-cyan)]">{data.scannedSummary.totalParts}</span></div>
			<div><span class="tron-text-muted">Transactions:</span> <span class="font-mono text-[var(--color-tron-cyan)]">{data.scannedSummary.totalTransactions}</span></div>
			<div><span class="tron-text-muted">Total value:</span> <span class="font-mono text-[var(--color-tron-cyan)]">{formatCurrency(data.scannedSummary.totalValue)}</span></div>
		</div>
		{/if}

		<div class="mb-3">
			<input
				type="text"
				placeholder="Search parts..."
				class="tron-input w-full max-w-xs text-sm"
				bind:value={scannedSearchQuery}
			/>
		</div>

		<div class="overflow-x-auto">
			<table class="tron-table">
				<thead>
					<tr>
						<th class="cursor-pointer select-none" onclick={() => toggleScannedSort('partNumber')}>Part # {scannedSortColumn === 'partNumber' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
						<th class="cursor-pointer select-none" onclick={() => toggleScannedSort('name')}>Name {scannedSortColumn === 'name' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
						<th class="cursor-pointer select-none" onclick={() => toggleScannedSort('category')}>Category {scannedSortColumn === 'category' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
						<th class="cursor-pointer select-none text-right" onclick={() => toggleScannedSort('stock')}>Stock {scannedSortColumn === 'stock' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
						<th class="cursor-pointer select-none text-right" onclick={() => toggleScannedSort('unitCost')}>Unit Cost {scannedSortColumn === 'unitCost' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
						<th class="cursor-pointer select-none text-right" onclick={() => toggleScannedSort('totalValue')}>Total Value {scannedSortColumn === 'totalValue' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
						<th class="cursor-pointer select-none text-right" onclick={() => toggleScannedSort('txCount')}>Txns {scannedSortColumn === 'txCount' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
						<th class="cursor-pointer select-none" onclick={() => toggleScannedSort('lastTxAt')}>Last Transaction {scannedSortColumn === 'lastTxAt' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
						<th class="cursor-pointer select-none" onclick={() => toggleScannedSort('lastSource')}>Source {scannedSortColumn === 'lastSource' ? (scannedSortDirection === 'asc' ? '▲' : scannedSortDirection === 'desc' ? '▼' : '') : ''}</th>
					</tr>
				</thead>
				<tbody>
					{#each filteredScannedItems as item (item.id)}
						<tr class="cursor-pointer hover:bg-white/5" onclick={() => window.location.href = `/parts/${item.id}`}>
							<td><button type="button" class="font-mono text-[var(--color-tron-cyan)] hover:underline cursor-pointer" onclick={(e) => { e.stopPropagation(); openWithdraw(item); }}>{item.partNumber}</button></td>
							<td>{item.name}</td>
							<td class="tron-text-muted">{item.category ?? '—'}</td>
							<td class="text-right font-mono {stockColor(item.stock)}">{item.stock}</td>
							<td class="text-right font-mono">{formatCurrency(item.unitCost)}</td>
							<td class="text-right font-mono">{formatCurrency(item.totalValue)}</td>
							<td class="text-right font-mono">{item.txCount}</td>
							<td class="tron-text-muted">{formatDate(item.lastTxAt)}</td>
							<td><TronBadge>{item.lastSource}</TronBadge></td>
						</tr>
					{:else}
						<tr><td colspan="9" class="tron-text-muted py-8 text-center">No scanned inventory data</td></tr>
					{/each}
				</tbody>
			</table>
		</div>

		<p class="tron-text-muted text-xs mt-3">Parts with no transactions are hidden from this view.</p>
	</TronCard>
	{/if}

{#if withdrawModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
		<div class="w-full max-w-md rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] p-6 shadow-xl">
			<h2 class="text-lg font-bold text-[var(--color-tron-cyan)]">Withdraw Inventory</h2>

			<div class="mt-3">
				<p class="text-sm text-[var(--color-tron-text)]">
					<span class="font-mono text-[var(--color-tron-cyan)]">{withdrawModal.partNumber}</span>
					— {withdrawModal.name}
				</p>
				<p class="text-sm text-[var(--color-tron-text-secondary)]">
					Current Stock: {withdrawModal.stock}
				</p>
			</div>

			<form
				method="POST"
				action="?/withdraw"
				use:enhance={() => {
					withdrawing = true;
					return async ({ result, update }) => {
						withdrawing = false;
						if (result.type === 'success') {
							withdrawModal = null;
							await update();
						}
					};
				}}
			>
				<input type="hidden" name="partId" value={withdrawModal.id} />

				<div class="mt-4">
					<label class="block text-sm text-[var(--color-tron-text)]">
						Quantity
						<input
							type="number"
							name="quantity"
							min="1"
							step="1"
							bind:value={withdrawQty}
							class="mt-1 block w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-3 py-2 text-sm text-[var(--color-tron-text)]"
							placeholder="Enter quantity to withdraw"
							required
						/>
					</label>
				</div>

				<div class="mt-3">
					<label class="block text-sm text-[var(--color-tron-text)]">
						Reason
						<input
							type="text"
							name="reason"
							bind:value={withdrawReason}
							class="mt-1 block w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-3 py-2 text-sm text-[var(--color-tron-text)]"
							placeholder="e.g., Used in assembly, damaged, expired"
							required
						/>
					</label>
				</div>

				<div class="mt-5 flex justify-end gap-3">
					<button
						type="button"
						onclick={() => (withdrawModal = null)}
						class="rounded px-4 py-2 text-sm text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]"
					>
						Cancel
					</button>
					<button
						type="submit"
						disabled={withdrawing || !withdrawQty || withdrawQty <= 0 || !withdrawReason.trim()}
						class="rounded bg-[var(--color-tron-red)] px-4 py-2 text-sm font-semibold text-white transition-opacity disabled:opacity-30"
					>
						{withdrawing ? 'Withdrawing...' : 'Withdraw'}
					</button>
				</div>
			</form>
		</div>
	</div>
{/if}

{#if form?.withdrawSuccess}
	<div class="fixed bottom-20 right-4 z-50 rounded-lg border border-green-500/30 bg-green-500/10 px-4 py-3 text-sm text-green-400 shadow-lg">
		{form.withdrawMessage}
	</div>
{/if}
</div>
