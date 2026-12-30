<script lang="ts">
	// Quick add: a title, and who gets it (me, a person, or holding). Enter adds; the box clears and keeps focus.
	import type { GoalRef } from '$lib/shared/goals';
	import { btnPrimary, createItem, field, personName, titleProblem, type Person } from './list-client';
	import { goalLabel } from './goals-client';

	let {
		people = [],
		meId,
		defaultTo = 'me',
		isManager = false,
		goals = [],
		onadded,
		onerror
	}: {
		people?: Person[];
		meId: string;
		/** 'me', 'holding' or a user id. */
		defaultTo?: string;
		/** Managers get a pin toggle and a one-line note (PRD 13 §8.2). */
		isManager?: boolean;
		/** Goals an item for my own list may go under: the ones I own or already have tasks under (PRD 24 R23). */
		goals?: GoalRef[];
		onadded?: () => void | Promise<void>;
		onerror?: (message: string) => void;
	} = $props();

	let title = $state('');
	// svelte-ignore state_referenced_locally
	let to = $state(defaultTo);
	let busy = $state(false);
	let problem = $state<string | null>(null);
	let notice = $state<string | null>(null);
	let pin = $state(false);
	let goalId = $state('');
	const pickGoal = $derived(goals.length > 0 && to === 'me');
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
		notice = null;
		const n = note.trim();
		// Optimistic: the box clears at once and keeps focus; a failure puts the text back.
		title = '';
		input?.focus();
		const res = await createItem({
			title: t,
			assigneeId: to === 'holding' ? null : to,
			...(pickGoal && goalId ? { goalId } : {}),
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
		// PRD 23 R9: work for someone else waits for the night's plan.
		if (res.data.placed === 'tonight') {
			const p = people.find((x) => x._id === to);
			notice = `Goes on ${p ? personName(p) : 'their'}${p ? "'s" : ''} list tonight.`;
		}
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
	{#if pickGoal}
		<select bind:value={goalId} class="{field} basis-full" aria-label="Goal" data-quick-goal>
			<option value="">No Goal</option>
			{#each goals as g (g.id)}
				<option value={g.id}>{goalLabel(g)}</option>
			{/each}
		</select>
	{/if}
	{#if notice}<p class="tron-text-secondary basis-full text-sm" role="status" data-placed-tonight>{notice}</p>{/if}
	{#if problem}<p class="basis-full text-sm" style="color: var(--color-tron-red);" role="alert" data-title-error>{problem}</p>{/if}
	{#if extras}
		<label class="tron-text-secondary flex min-h-11 items-center gap-2 text-sm">
			<input type="checkbox" bind:checked={pin} />
			Pin
		</label>
		<input class="{field} min-w-0 flex-1 basis-48" type="text" maxlength="200" placeholder="Note" aria-label="Note" bind:value={note} autocomplete="off" />
	{/if}
</form>
