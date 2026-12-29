<script lang="ts">
	// An item's deliverables: tap one to step it Pending → In Progress → Done, add one, keep a note on each.
	// Writes go to /api/list/items/[id]/deliverables; the parent gets the server's item back.
	import { btn, btnPrimary, changeDeliverables, chip, field, type DeliverableChange, type ListItem } from './list-client';

	let {
		item,
		canWrite = false,
		onreplace,
		onerror
	}: {
		item: ListItem;
		canWrite?: boolean;
		onreplace?: (item: ListItem) => void;
		onerror?: (message: string) => void;
	} = $props();

	type Row = ListItem['deliverables'][number];
	// Local copy so a tap shows at once; re-synced when the item changes.
	// svelte-ignore state_referenced_locally
	let rows = $state<Row[]>(item.deliverables);
	$effect(() => {
		rows = item.deliverables;
	});
	let title = $state('');
	let busy = $state(false);
	let noteFor = $state<string | null>(null);
	let note = $state('');

	const NEXT: Record<string, string> = { pending: 'in_progress', in_progress: 'done', done: 'pending' };
	const LABEL: Record<string, string> = { pending: 'Pending', in_progress: 'In Progress', done: 'Done' };
	const COLOR: Record<string, string> = { pending: '#94a3b8', in_progress: '#38bdf8', done: '#22c55e' };

	async function send(change: DeliverableChange, guess: Row[]) {
		if (busy) return false;
		busy = true;
		const before = rows;
		rows = guess;
		const res = await changeDeliverables(item.id, change);
		busy = false;
		if (!res.ok) {
			rows = before;
			onerror?.(res.error);
			return false;
		}
		rows = res.data.item.deliverables;
		onreplace?.(res.data.item);
		return true;
	}
	const step = (d: Row) => {
		const status = NEXT[d.status] ?? 'in_progress';
		return send({ op: 'set', deliverableId: d.id, status }, rows.map((r) => (r.id === d.id ? { ...r, status } : r)));
	};
	async function add(e: SubmitEvent) {
		e.preventDefault();
		const t = title.trim();
		if (!t) return;
		if (await send({ op: 'add', titles: [t] }, [...rows, { id: `new-${Date.now()}`, title: t, status: 'pending', note: null }])) title = '';
	}
	async function saveNote(e: SubmitEvent, d: Row) {
		e.preventDefault();
		const n = note.trim();
		if (await send({ op: 'set', deliverableId: d.id, note: n }, rows.map((r) => (r.id === d.id ? { ...r, note: n || null } : r)))) noteFor = null;
	}
	const remove = (d: Row) => send({ op: 'remove', deliverableId: d.id }, rows.filter((r) => r.id !== d.id));
</script>

<div class="space-y-2" data-deliverables>
	{#if rows.length === 0}
		<p class="tron-text-muted text-sm">No deliverables yet.</p>
	{/if}
	<ul class="space-y-2">
		{#each rows as d (d.id)}
			<li class="space-y-1">
				<div class="flex items-start gap-2">
					<button
						type="button"
						class="{btn} shrink-0 px-2"
						style="color: {COLOR[d.status] ?? COLOR.pending}; border-color: {COLOR[d.status] ?? COLOR.pending}66;"
						disabled={!canWrite || busy}
						aria-label="{d.title}: {LABEL[d.status] ?? d.status}"
						onclick={() => step(d)}
					>
						{LABEL[d.status] ?? d.status}
					</button>
					<div class="min-w-0 flex-1 py-2.5">
						<p class="tron-text-primary break-words text-sm {d.status === 'done' ? 'line-through opacity-70' : ''}">{d.title}</p>
						{#if d.note}<p class="tron-text-muted break-words text-xs">{d.note}</p>{/if}
					</div>
					{#if canWrite}
						<button
							type="button"
							class="{btn} shrink-0 px-2"
							disabled={busy}
							onclick={() => {
								note = d.note ?? '';
								noteFor = noteFor === d.id ? null : d.id;
							}}>Note</button>
					{/if}
				</div>
				{#if noteFor === d.id}
					<form class="flex flex-wrap gap-2" onsubmit={(e) => saveNote(e, d)}>
						<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="500" placeholder="Note" aria-label="Note" bind:value={note} />
						<button type="submit" class={btnPrimary} disabled={busy}>Save</button>
						<button type="button" class={btn} disabled={busy} onclick={() => remove(d)}>Remove</button>
					</form>
				{/if}
			</li>
		{/each}
	</ul>
	{#if canWrite}
		<form class="flex gap-2" onsubmit={add}>
			<input class="{field} min-w-0 flex-1" type="text" maxlength="200" placeholder="Add A Deliverable" aria-label="Add A Deliverable" bind:value={title} autocomplete="off" />
			<button type="submit" class={btn} disabled={busy || !title.trim()}>Add</button>
		</form>
	{/if}
</div>
