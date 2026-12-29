<script lang="ts">
	// Quick add: a title, and who gets it (me, a person, or holding). Enter adds; the box clears and keeps focus.
	import { btnPrimary, createItem, field, personName, titleProblem, type Person } from './list-client';

	let {
		people = [],
		meId,
		defaultTo = 'me',
		isManager = false,
		onadded,
		onerror
	}: {
		people?: Person[];
		meId: string;
		/** 'me', 'holding' or a user id. */
		defaultTo?: string;
		/** Managers get a pin toggle and a one-line note (PRD 13 §8.2). */
		isManager?: boolean;
		onadded?: () => void | Promise<void>;
		onerror?: (message: string) => void;
	} = $props();

	let title = $state('');
	// svelte-ignore state_referenced_locally
	let to = $state(defaultTo);
	let busy = $state(false);
	let problem = $state<string | null>(null);
	let pin = $state(false);
	let note = $state('');
	// Pin and note go with an item given to a person, not to holding.
	const extras = $derived(isManager && to !== 'holding');
	let input: HTMLInputElement | undefined = $state();

	const others = $derived(people.filter((p) => p._id !== meId));

	async function add(e: SubmitEvent) {
		e.preventDefault();
		const t = title.trim();
		if (busy) return;
		problem = titleProblem(t);
		if (problem) {
			input?.focus();
			return;
		}
		busy = true;
		const n = note.trim();
		// Optimistic: the box clears at once and keeps focus; a failure puts the text back.
		title = '';
		input?.focus();
		const res = await createItem({
			title: t,
			assigneeId: to === 'holding' ? null : to,
			...(extras && pin ? { pin: true } : {}),
			...(extras && n ? { note: n } : {})
		});
		busy = false;
		if (!res.ok) {
			if (!title) title = t;
			onerror?.(res.error);
			return;
		}
		note = '';
		pin = false;
		await onadded?.();
		input?.focus();
	}
</script>

<form class="flex flex-wrap gap-2" onsubmit={add}>
	<input
		bind:this={input}
		bind:value={title}
		class="{field} min-w-0 flex-1 basis-56"
		type="text"
		placeholder="Add An Item"
		aria-invalid={!!problem}
		oninput={() => (problem = null)}
		aria-label="Add An Item"
		autocomplete="off"
		enterkeyhint="done"
	/>
	<select bind:value={to} class="{field} w-auto max-w-[45%] flex-none" aria-label="Give To">
		<option value="me">Me</option>
		<option value="holding">Holding</option>
		{#each others as p (p._id)}
			<option value={p._id}>{personName(p)}</option>
		{/each}
	</select>
	<button type="submit" class={btnPrimary} disabled={busy}>Add</button>
	{#if problem}<p class="basis-full text-sm" style="color: var(--color-tron-red);" role="alert" data-title-error>{problem}</p>{/if}
	{#if extras}
		<label class="tron-text-secondary flex min-h-11 items-center gap-2 text-sm">
			<input type="checkbox" bind:checked={pin} />
			Pin
		</label>
		<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="200" placeholder="Note" aria-label="Note" bind:value={note} autocomplete="off" />
	{/if}
</form>
