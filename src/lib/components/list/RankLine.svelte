<script lang="ts">
	// The order line under a list's header: when it was ranked, or that it is in the owner's order today, and the button to rank it again.
	import { invalidateAll } from '$app/navigation';
	import { rankList, type ListItem, type ListOrder } from './list-client';

	let {
		items,
		order,
		userId = 'me',
		canRank = false
	}: {
		items: ListItem[];
		order: ListOrder;
		/** 'me' or a user id. */
		userId?: string;
		canRank?: boolean;
	} = $props();

	let busy = $state(false);
	let message = $state<string | null>(null);
	let timer: ReturnType<typeof setTimeout> | null = null;

	const open = $derived(items.filter((i) => i.listStatus === 'on_list' || i.listStatus === 'doing' || i.listStatus === 'waiting'));
	const rankedAt = $derived(open.reduce<string | null>((m, i) => (i.rankedAt && (!m || i.rankedAt > m) ? i.rankedAt : m), null));
	const anyScore = $derived(open.some((i) => i.listPriority !== null));
	const label = $derived(
		busy
			? 'Ranking…'
			: order === 'hand'
				? 'Your Order Today'
				: anyScore && rankedAt
					? `Ranked ${new Date(rankedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
					: 'Not Ranked Yet'
	);
	const action = $derived(order === 'ai' && !anyScore ? 'Rank Now' : 'Re-Rank');

	async function rank() {
		if (busy) return;
		busy = true;
		message = null;
		const res = await rankList(userId);
		if (!res.ok) {
			message = res.error;
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => (message = null), 5000);
		}
		await invalidateAll();
		busy = false;
	}
</script>

{#if open.length}
	<p class="tron-text-muted flex flex-wrap items-center gap-x-2 text-sm" data-rank-line>
		<span>{label}</span>
		{#if canRank}
			<span aria-hidden="true">·</span>
			<button type="button" class="min-h-11 underline hover:text-[var(--color-tron-cyan)] disabled:opacity-40" disabled={busy} onclick={rank}>
				{action}
			</button>
		{/if}
		{#if message}<span role="alert" style="color: var(--color-tron-red);">{message}</span>{/if}
	</p>
{/if}
