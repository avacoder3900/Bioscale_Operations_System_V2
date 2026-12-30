<script lang="ts">
	/**
	 * A PO at a glance after it is read: the paper on one side, the part numbers
	 * read from it on the other. Each row jumps to its line on the session page.
	 */
	interface PreviewLine {
		lineNo: number;
		buyerPartNumber: string;
		supplierPartNumber: string;
		description: string;
		partNumber: string;
		partName: string;
		matched: boolean;
		critical: boolean;
		flags: string[];
		qtyOrdered: number;
		uom: string;
		unitsPerPack: number;
	}
	interface PreviewDocument { id: string; kind: string; lineNo: number | null; fileUrl: string; fileName: string }
	interface Props {
		po: { id: string; poNumber: string; supplierName: string; lines: PreviewLine[]; documents: PreviewDocument[] };
	}
	let { po }: Props = $props();

	const isPdf = (d: PreviewDocument) => /\.pdf$/i.test(d.fileUrl);
	// The paperwork itself; the newest shows first. COCs and line documents are not the PO.
	const pages = $derived(po.documents.filter((d) => !d.lineNo && (d.kind === 'po' || d.kind === 'packing_slip')));
	let pickedId = $state('');
	const page = $derived(pages.find((d) => d.id === pickedId) ?? pages[pages.length - 1]);
	// A line with no supplier number carries our own number in that field.
	const supplierPn = (l: PreviewLine) => (l.supplierPartNumber !== l.buyerPartNumber ? l.supplierPartNumber : '');
</script>

<div class="mt-3 rounded border border-[var(--color-tron-cyan)]/40 p-3">
	<h3 class="mb-3 text-sm font-semibold text-[var(--color-tron-text)]">
		PO <span class="font-mono">{po.poNumber}</span> · {po.supplierName} · {po.lines.length} {po.lines.length === 1 ? 'Line' : 'Lines'}
	</h3>
	<div class="grid gap-4 {page ? 'lg:grid-cols-[2fr_3fr]' : ''}">
		{#if page}
			<div class="order-2 min-w-0 lg:order-1">
				{#if pages.length > 1}
					<div class="mb-2 flex flex-wrap gap-2">
						{#each pages as d, i (d.id)}
							<button
								type="button"
								class="min-h-[44px] min-w-[44px] rounded border px-3 text-sm {d.id === page.id
									? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]'
									: 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)]'}"
								aria-pressed={d.id === page.id}
								aria-label="Document {i + 1}"
								onclick={() => (pickedId = d.id)}
							>{i + 1}</button>
						{/each}
					</div>
				{/if}
				{#if isPdf(page)}
					<iframe src={page.fileUrl} title={page.fileName} class="h-[60vh] w-full rounded bg-white"></iframe>
				{:else}
					<a href={page.fileUrl} target="_blank" rel="noopener">
						<img src={page.fileUrl} alt={page.fileName} class="max-h-[60vh] w-full rounded bg-white object-contain" />
					</a>
				{/if}
				<a href={page.fileUrl} target="_blank" rel="noopener" class="mt-1 block truncate text-xs text-[var(--color-tron-cyan)] hover:underline">{page.fileName}</a>
			</div>
		{/if}
		<!-- On a narrow screen the part numbers come before the paper. -->
		<div class="order-1 min-w-0 overflow-x-auto lg:order-2">
			{#if po.lines.length}
				<table class="w-full text-left text-sm">
					<thead class="text-xs text-[var(--color-tron-text-secondary)]">
						<tr>
							<th class="py-2 pr-3 font-semibold">Line</th>
							<th class="py-2 pr-3 font-semibold">Part Numbers On Paper</th>
							<th class="py-2 pr-3 font-semibold">BIMS Part</th>
							<th class="py-2 text-right font-semibold">Ordered</th>
						</tr>
					</thead>
					<tbody>
						{#each po.lines as line (line.lineNo)}
							<tr class="border-t border-[var(--color-tron-border)] align-top">
								<td class="py-2 pr-3">
									<a href="#line-{po.id}-{line.lineNo}" class="font-mono text-[var(--color-tron-cyan)] hover:underline" aria-label="Go To Line {line.lineNo}">{line.lineNo}</a>
								</td>
								<td class="py-2 pr-3">
									{#if line.buyerPartNumber}
										<div class="whitespace-nowrap text-[var(--color-tron-text)]"><span class="text-xs text-[var(--color-tron-text-secondary)]">Brevitest</span> <span class="font-mono">{line.buyerPartNumber}</span></div>
									{/if}
									{#if supplierPn(line)}
										<div class="whitespace-nowrap text-[var(--color-tron-text)]"><span class="text-xs text-[var(--color-tron-text-secondary)]">Supplier</span> <span class="font-mono">{supplierPn(line)}</span></div>
									{/if}
									{#if !line.buyerPartNumber && !supplierPn(line)}
										<div class="font-semibold text-yellow-300">No Part Number</div>
									{/if}
									{#if line.description}
										<div class="text-xs text-[var(--color-tron-text-secondary)]">{line.description}</div>
									{/if}
								</td>
								<td class="py-2 pr-3">
									{#if line.matched}
										<div class="whitespace-nowrap font-mono text-[var(--color-tron-cyan)]">{line.partNumber}</div>
										<div class="text-xs text-[var(--color-tron-text)]">{line.partName}</div>
									{:else}
										<div class="font-semibold text-yellow-300">No BIMS Part Yet</div>
									{/if}
									{#if line.critical}
										<div class="text-xs font-bold text-fuchsia-300">Critical Part</div>
									{/if}
									{#if line.flags.length}
										<a href="#line-{po.id}-{line.lineNo}" class="mt-1 inline-block rounded bg-yellow-400 px-1.5 py-0.5 text-xs font-bold text-black">⚠ Check</a>
									{/if}
								</td>
								<td class="whitespace-nowrap py-2 text-right text-[var(--color-tron-text)]">
									<span class="font-mono">{line.qtyOrdered}</span> {line.uom}{#if line.unitsPerPack > 1}{' '}× <span class="font-mono">{line.unitsPerPack}</span>{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			{:else}
				<p class="text-sm text-[var(--color-tron-text-secondary)]">No lines</p>
			{/if}
		</div>
	</div>
</div>
