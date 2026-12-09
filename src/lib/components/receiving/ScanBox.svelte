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
	}
	let { label, onScan, autofocus = false, class: className = '' }: Props = $props();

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

	function onKeydown(e: KeyboardEvent) {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		const code = value.trim();
		value = '';
		if (!code) return;
		queue.push(code);
		pending = queue.length;
		void pump();
	}
</script>

<label class="block {className}">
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
