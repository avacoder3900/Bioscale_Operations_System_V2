<script lang="ts">
	/**
	 * A scan box that follows the BIMS scanner rule (CLAUDE.md, Common Pitfalls):
	 * the input is never disabled, Enter takes the value and clears the box at
	 * once, and codes go through one worker in the order they were scanned.
	 */
	interface Props {
		label: string;
		onScan: (code: string) => Promise<void>;
		autofocus?: boolean;
		class?: string;
		/**
		 * Test mode only: shows a button that types this code into the box and
		 * sends it, exactly as a scanner would. Leave unset on live pages.
		 */
		testCode?: () => string;
		testLabel?: string;
	}
	let { label, onScan, autofocus = false, class: className = '', testCode, testLabel = 'Random Test Barcode' }: Props = $props();

	let value = $state('');
	let pending = $state(0);
	const queue: string[] = [];
	let working = false;

	async function pump() {
		if (working) return;
		working = true;
		try {
			while (queue.length) {
				const code = queue.shift()!;
				try {
					await onScan(code);
				} catch (err) {
					console.error('[ScanBox] scan failed:', err);
				}
				pending = queue.length;
			}
		} finally {
			working = false;
		}
	}

	function send(code: string) {
		if (!code) return;
		queue.push(code);
		pending = queue.length;
		void pump();
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		const code = value.trim();
		value = '';
		send(code);
	}

	// Show the made-up code in the box for a moment, then send it like a scan.
	let lastTest = $state('');
	function useTestCode() {
		if (!testCode) return;
		const code = testCode();
		lastTest = code;
		send(code);
	}
</script>

<div class={className}>
<label class="block">
	<span class="mb-1 block text-xs font-semibold text-[var(--color-tron-text-secondary)]">{label}</span>
	<!-- svelte-ignore a11y_autofocus -->
	<input
		type="text"
		class="tron-input w-full min-h-[44px] font-mono text-base"
		autocomplete="off"
		autocapitalize="off"
		spellcheck="false"
		{autofocus}
		bind:value
		onkeydown={onKeydown}
	/>
	{#if pending > 0}
		<span class="mt-1 block text-xs text-[var(--color-tron-text-secondary)]">Checking {pending}</span>
	{/if}
</label>
{#if testCode}
	<div class="mt-2 flex flex-wrap items-center gap-2">
		<button
			type="button"
			class="rounded border border-yellow-400 px-3 py-1.5 text-xs font-semibold text-yellow-300 hover:bg-yellow-400/10"
			onclick={useTestCode}
		>
			{testLabel}
		</button>
		{#if lastTest}
			<span class="font-mono text-xs text-yellow-300">{lastTest}</span>
		{/if}
	</div>
{/if}
</div>
