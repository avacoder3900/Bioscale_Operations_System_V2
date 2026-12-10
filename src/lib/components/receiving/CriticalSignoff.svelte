<script lang="ts">
	/**
	 * The sign-off popup for a critical part. It shows the part's spec or drawing
	 * and takes one of the two signatures: the operator's first, a manager's
	 * second. A manager signs from their own login, or by scanning their badge on
	 * the receiver's tablet.
	 */
	import ScanBox from './ScanBox.svelte';
	import { TronButton } from '$lib/components/ui';

	interface SpecFile { id: string; fileUrl: string; fileName: string }
	interface Signature { by: string; at: string | null; decision: string; reason: string; via: string }
	interface Props {
		stage: 'operator' | 'manager';
		poNumber: string;
		line: { lineNo: number; partNumber: string; partName: string; uom: string; qtyOrdered: number; specs: SpecFile[]; operatorSignoff: Signature | null };
		qty: string;
		/** Manager stage: this login cannot give the second signature, so a badge must. */
		needBadge: boolean;
		errorText: string;
		onSign: (fields: { decision: 'approve' | 'reject'; reason: string; badge: string }) => Promise<boolean>;
		onUploadSpec: (input: HTMLInputElement) => Promise<void>;
		onClose: () => void;
	}
	let { stage, poNumber, line, qty, needBadge, errorText, onSign, onUploadSpec, onClose }: Props = $props();

	let rejecting = $state(false);
	let reason = $state('');
	let badge = $state('');
	let busy = $state(false);
	let uploading = $state(false);

	const isImage = (name: string) => /\.(jpe?g|png|webp|gif|bmp)$/i.test(name);
	const isPdf = (name: string) => /\.pdf$/i.test(name);
	const noSpec = $derived(line.specs.length === 0);
	const badgeMissing = $derived(needBadge && !badge);
	// The operator signs against the spec, so there has to be one. A rejection needs none.
	const cannotApprove = $derived(busy || badgeMissing || (stage === 'operator' && noSpec));

	async function sign(decision: 'approve' | 'reject') {
		if (busy) return;
		busy = true;
		try {
			await onSign({ decision, reason: reason.trim(), badge });
		} finally {
			busy = false;
		}
	}

	async function upload(input: HTMLInputElement) {
		uploading = true;
		try {
			await onUploadSpec(input);
		} finally {
			uploading = false;
		}
	}

	function when(d: string | null): string {
		return d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
	}
</script>

<div class="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/85 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label="Critical Part Sign-Off">
	<div class="w-full max-w-3xl rounded border-2 border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg,#0b1220)] p-4 sm:p-6">
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div>
				<h2 class="text-lg font-bold text-[var(--color-tron-text)]">Critical Part · {stage === 'operator' ? 'Operator Sign-Off' : 'Manager Sign-Off'}</h2>
				<div class="mt-1 text-sm">
					<span class="font-mono text-[var(--color-tron-cyan)]">{line.partNumber}</span>
					<span class="ml-2 text-[var(--color-tron-text)]">{line.partName}</span>
				</div>
				<div class="text-xs text-[var(--color-tron-text-secondary)]">PO {poNumber} · Line {line.lineNo}</div>
			</div>
			<div class="text-right text-sm text-[var(--color-tron-text)]">
				<div>Ordered <span class="font-mono">{line.qtyOrdered}</span> {line.uom}</div>
				<div class="text-base font-semibold">Received <span class="font-mono">{qty}</span> {line.uom}</div>
			</div>
		</div>

		{#if stage === 'manager' && line.operatorSignoff}
			<div class="mt-3 rounded bg-green-500/10 px-3 py-2 text-sm text-green-300">
				Operator Approved · {line.operatorSignoff.by} · {when(line.operatorSignoff.at)}
			</div>
		{/if}

		<div class="mt-4">
			<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
				<h3 class="text-sm font-semibold text-[var(--color-tron-text)]">Spec And Drawing</h3>
				<label class="tron-button flex min-h-[44px] cursor-pointer items-center px-4 text-sm">
					{uploading ? 'Uploading' : 'Upload Spec Or Drawing'}
					<input type="file" class="hidden" accept="image/*,application/pdf" multiple onchange={(e) => upload(e.currentTarget)} />
				</label>
			</div>
			{#if noSpec}
				<div class="rounded border-2 border-yellow-400 bg-yellow-400/10 px-3 py-3 text-sm font-semibold text-yellow-300">
					⚠ No Spec Or Drawing In BIMS For {line.partNumber}
				</div>
			{/if}
			<div class="space-y-3">
				{#each line.specs as f (f.id)}
					<div class="rounded border border-[var(--color-tron-border)] p-2">
						<a href={f.fileUrl} target="_blank" rel="noopener" class="mb-2 block text-xs text-[var(--color-tron-cyan)] hover:underline">{f.fileName}</a>
						{#if isImage(f.fileName)}
							<a href={f.fileUrl} target="_blank" rel="noopener"><img src={f.fileUrl} alt={f.fileName} class="max-h-[60vh] w-full rounded bg-white object-contain" /></a>
						{:else if isPdf(f.fileName)}
							<iframe src={f.fileUrl} title={f.fileName} class="h-[60vh] w-full rounded bg-white"></iframe>
						{/if}
					</div>
				{/each}
			</div>
		</div>

		{#if needBadge}
			<div class="mt-4">
				<ScanBox class="w-full sm:w-80" label="Scan Manager Badge" autofocus onScan={async (code) => { badge = code; }} />
				{#if badge}
					<div class="mt-1 text-sm text-green-300">Badge Scanned</div>
				{/if}
			</div>
		{/if}

		{#if rejecting}
			<label class="mt-4 block">
				<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">Reason For Rejecting</span>
				<input class="tron-input min-h-[48px] w-full text-base" bind:value={reason} autocomplete="off" />
			</label>
		{/if}

		{#if errorText}
			<div class="mt-4 rounded border border-red-500/40 bg-red-950 px-3 py-2 text-sm text-red-300" role="alert">{errorText}</div>
		{/if}

		<div class="mt-5 flex flex-wrap items-center gap-3">
			{#if rejecting}
				<TronButton variant="danger" class="min-h-[52px] px-8 text-base" disabled={busy || badgeMissing || !reason.trim()} onclick={() => sign('reject')}>Confirm Reject</TronButton>
				<TronButton class="min-h-[52px] px-6 text-base" onclick={() => (rejecting = false)}>Back</TronButton>
			{:else}
				<TronButton variant="primary" class="min-h-[52px] px-10 text-lg" disabled={cannotApprove} onclick={() => sign('approve')}>Approve</TronButton>
				<TronButton variant="danger" class="min-h-[52px] px-8 text-base" disabled={busy} onclick={() => (rejecting = true)}>Reject</TronButton>
			{/if}
			<TronButton class="ml-auto min-h-[52px] px-6 text-base" onclick={onClose}>Cancel</TronButton>
		</div>
	</div>
</div>
