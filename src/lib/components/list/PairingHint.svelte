<script lang="ts">
	// One dismissible line above Doing: pair an agent item with a hands-on item. A nudge only; it never blocks a start.
	import { invalidateAll } from '$app/navigation';
	import { changeItem, btn, btnPrimary, type Pairing } from './list-client';

	let {
		pairing,
		ownerId,
		today,
		canWrite = false,
		canSpawn = false,
		onerror
	}: {
		pairing: Pairing | null;
		ownerId: string;
		/** Lab day; a dismissal lasts until it changes. */
		today: string;
		canWrite?: boolean;
		canSpawn?: boolean;
		onerror?: (message: string) => void;
	} = $props();

	const key = $derived(`list-pairing-dismissed:${ownerId}`);
	let dismissedDay = $state<string | null>(null);
	let busy = $state(false);

	$effect(() => {
		try {
			dismissedDay = localStorage.getItem(key);
		} catch {
			dismissedDay = null;
		}
	});

	const hint = $derived(pairing?.hint ?? null);

	function dismiss() {
		dismissedDay = today;
		try {
			localStorage.setItem(key, today);
		} catch {
			// Private mode: dismissed for this page view only.
		}
	}

	async function start() {
		if (!hint || busy) return;
		busy = true;
		const ids = [hint.handsOnItemId, hint.agentItemId].filter((x): x is string => !!x);
		for (const id of ids) {
			const res = await changeItem(id, { status: 'doing' });
			if (!res.ok) onerror?.(res.error);
		}
		await invalidateAll();
		busy = false;
		// The agent item: open its Spawn dialog when this person may start sessions (R35).
		const agentId = hint.agentItemId;
		if (agentId && canSpawn) {
			setTimeout(() => {
				const slot = document.querySelector(`[data-item-id="${CSS.escape(agentId)}"] [data-slot="spawn"]`);
				slot?.scrollIntoView({ block: 'center' });
				(slot?.querySelector('button:not([disabled])') as HTMLButtonElement | null)?.click();
			}, 150);
		}
	}
</script>

{#if hint && dismissedDay !== today}
	<div
		class="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg-secondary)] px-3 py-2"
		data-pairing-hint={hint.kind}
	>
		<p class="tron-text-secondary min-w-0 flex-1 basis-56 break-words text-sm">{hint.text}</p>
		{#if canWrite}
			<button type="button" class={btnPrimary} disabled={busy} onclick={start}>{hint.button}</button>
		{/if}
		<button type="button" class="{btn} w-11 px-0" aria-label="Dismiss" onclick={dismiss}>×</button>
	</div>
{/if}
