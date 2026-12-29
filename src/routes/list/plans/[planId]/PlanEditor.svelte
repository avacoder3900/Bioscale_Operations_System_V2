<script lang="ts">
	// Draft plan editor (hub PRD 14 C3). Edits are local until Save; Ask What's Missing, Finalize and
	// Discard save first. A final plan never reaches this component.
	import { goto, invalidateAll } from '$app/navigation';
	import { chip } from '$lib/components/list/list-client';

	type Step = { title: string; description: string; doneWhen: string; ownerUsername: string | null; taskId?: string | null };
	type Gap = { step: number | null; field: string; question: string };
	type Draft = { id: string; title: string; context: string; goal: string; deliverable: string; steps: Step[]; gaps: Gap[]; reviewer: { username: string } | null; reviewTaskId: string | null };

	let {
		draft,
		people,
		canWrite,
		waitingDays,
		meeting
	}: {
		draft: Draft;
		people: { username: string; name: string }[];
		canWrite: boolean;
		waitingDays: number;
		meeting: { id: string; title: string } | null;
	} = $props();

	const copy = (d: Draft) => ({
		title: d.title,
		context: d.context,
		goal: d.goal,
		deliverable: d.deliverable,
		steps: d.steps.map((s) => ({ ...s, ownerUsername: s.ownerUsername ?? '' }))
	});
	// svelte-ignore state_referenced_locally
	let f = $state(copy(draft));
	// svelte-ignore state_referenced_locally
	let saved = $state(JSON.stringify(copy(draft)));
	const dirty = $derived(JSON.stringify(f) !== saved);

	let busy = $state<string | null>(null);
	let error = $state<string | null>(null);
	let notice = $state<string | null>(null);
	let gaps = $state<Gap[] | null>(null);
	let confirmDiscard = $state(false);

	async function call(path: string, method: 'POST' | 'PATCH', body?: unknown) {
		const res = await fetch(path, {
			method,
			headers: body === undefined ? undefined : { 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body)
		});
		const out = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(out?.error ?? `Request failed (${res.status})`);
		return out;
	}

	async function persist(): Promise<Draft> {
		const out = await call(`/api/list/plans/${draft.id}`, 'PATCH', {
			...f,
			steps: f.steps.map((s) => ({ ...s, ownerUsername: s.ownerUsername || null }))
		});
		f = copy(out.plan);
		saved = JSON.stringify(f);
		return out.plan;
	}

	async function act(key: string, run: () => Promise<void>) {
		if (busy) return;
		busy = key;
		error = null;
		notice = null;
		try {
			await run();
		} catch (e: any) {
			error = e?.message ?? 'Something went wrong';
		} finally {
			busy = null;
		}
	}

	const save = () =>
		act('save', async () => {
			await persist();
			gaps = null;
			notice = 'Saved.';
		});
	const ask = () =>
		act('ask', async () => {
			gaps = (await persist()).gaps;
		});
	const finalize = () =>
		act('finalize', async () => {
			await persist();
			const out = await call(`/api/list/plans/${draft.id}/finalize`, 'POST');
			notice = `Finalized. ${out.taskIds.length} ${out.taskIds.length === 1 ? 'item' : 'items'} created.`;
			await invalidateAll();
		});
	const discard = () =>
		act('discard', async () => {
			await call(`/api/list/plans/${draft.id}/discard`, 'POST');
			await goto(meeting ? `/list/voice/meeting/${meeting.id}` : '/list/plans');
		});

	const addStep = () => f.steps.push({ title: '', description: '', doneWhen: '', ownerUsername: '' });
	const removeStep = (i: number) => f.steps.splice(i, 1);
	function moveStep(i: number, by: -1 | 1) {
		const j = i + by;
		if (j < 0 || j >= f.steps.length) return;
		[f.steps[i], f.steps[j]] = [f.steps[j], f.steps[i]];
	}

	const planGaps = $derived((gaps ?? []).filter((g) => g.step === null));
	const stepGaps = (i: number) => (gaps ?? []).filter((g) => g.step === i);

	const card = 'rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)]';
	const input =
		'w-full rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)] disabled:opacity-60';
	const label = 'block text-xs font-semibold uppercase tracking-wide text-[var(--color-tron-text-secondary)]';
	const btn =
		'rounded-lg border border-[var(--color-tron-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
	const small =
		'rounded border border-[var(--color-tron-border)] px-2 py-1 text-xs font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
	const ro = $derived(!canWrite || !!busy);
</script>

<header class="space-y-1">
	<a href="/list/plans" class="tron-text-muted text-sm underline">Plans</a>
	<h2 class="tron-text-primary flex flex-wrap items-center gap-2 break-words text-2xl font-bold">
		{f.title || 'Untitled Plan'}
		<span class={chip} style="background: rgba(245,158,11,0.15); color: #f59e0b;">Draft</span>
	</h2>
	<p class="tron-text-secondary flex flex-wrap gap-x-3 text-sm">
		{#if meeting}<a class="underline" href="/list/voice/meeting/{meeting.id}">{meeting.title}</a>{/if}
		<span>Waiting {waitingDays} {waitingDays === 1 ? 'Day' : 'Days'}{draft.reviewer ? ` For ${draft.reviewer.username}` : ''}</span>
		{#if draft.reviewTaskId}<a class="underline" href="/list/item/{draft.reviewTaskId}">Review Item</a>{/if}
	</p>
</header>

{#if error}<p class="text-sm" style="color: var(--color-tron-red);" role="alert">{error}</p>{/if}
{#if notice}<p class="tron-text-secondary text-sm" role="status">{notice}</p>{/if}

{#if gaps}
	<section class="{card} space-y-1 p-3" aria-label="What Is Missing">
		<h3 class="tron-text-secondary text-sm font-bold uppercase tracking-wide">What Is Missing</h3>
		{#if gaps.length === 0}
			<p class="tron-text-primary text-sm" role="status">Nothing is missing.</p>
		{:else}
			<ul class="list-disc space-y-1 pl-5 text-sm text-[var(--color-tron-text-primary)]">
				{#each planGaps as g (g.field)}<li>{g.question}</li>{/each}
				{#each f.steps as _, i (i)}
					{#each stepGaps(i) as g (g.field)}<li>{g.question}</li>{/each}
				{/each}
			</ul>
		{/if}
	</section>
{/if}

<section class="{card} space-y-3 p-3">
	<label class="block space-y-1">
		<span class={label}>Title</span>
		<input class={input} maxlength="160" disabled={ro} bind:value={f.title} />
	</label>
	<label class="block space-y-1">
		<span class={label}>Context</span>
		<textarea class={input} rows="3" disabled={ro} bind:value={f.context}></textarea>
	</label>
	<label class="block space-y-1">
		<span class={label}>Goal</span>
		<textarea class={input} rows="2" disabled={ro} bind:value={f.goal}></textarea>
	</label>
	<label class="block space-y-1">
		<span class={label}>Deliverable</span>
		<textarea class={input} rows="2" disabled={ro} bind:value={f.deliverable}></textarea>
	</label>
</section>

<section class="space-y-2">
	<h3 class="tron-text-secondary text-sm font-bold uppercase tracking-wide">Steps</h3>
	{#each f.steps as s, i (i)}
		<div class="{card} space-y-2 p-3" data-step={i}>
			<div class="flex flex-wrap items-center gap-2">
				<span class="tron-text-secondary text-sm font-bold">Step {i + 1}</span>
				<span class="flex-1"></span>
				{#if canWrite}
					<button type="button" class={small} disabled={!!busy || i === 0} onclick={() => moveStep(i, -1)}>Move Up</button>
					<button type="button" class={small} disabled={!!busy || i === f.steps.length - 1} onclick={() => moveStep(i, 1)}>Move Down</button>
					<button type="button" class={small} disabled={!!busy} onclick={() => removeStep(i)}>Remove</button>
				{/if}
			</div>
			<label class="block space-y-1">
				<span class={label}>Short Line</span>
				<input class={input} maxlength="200" disabled={ro} bind:value={s.title} />
			</label>
			<label class="block space-y-1">
				<span class={label}>Description</span>
				<textarea class={input} rows="2" disabled={ro} bind:value={s.description}></textarea>
			</label>
			<label class="block space-y-1">
				<span class={label}>Done When</span>
				<input class={input} disabled={ro} bind:value={s.doneWhen} />
			</label>
			<label class="block space-y-1">
				<span class={label}>Owner</span>
				<select class={input} disabled={ro} bind:value={s.ownerUsername}>
					<option value="">Holding</option>
					{#each people as p (p.username)}<option value={p.username}>{p.name}</option>{/each}
				</select>
			</label>
			{#if stepGaps(i).length}
				<ul class="list-disc space-y-0.5 pl-5 text-xs" style="color: #f59e0b;">
					{#each stepGaps(i) as g (g.field)}<li>{g.question}</li>{/each}
				</ul>
			{/if}
		</div>
	{/each}
	{#if canWrite}
		<button type="button" class={btn} disabled={!!busy} onclick={addStep}>Add Step</button>
	{/if}
</section>

{#if canWrite}
	<section class="flex flex-wrap items-center gap-2">
		<button type="button" class={btn} disabled={!!busy || !dirty} onclick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
		<button type="button" class={btn} disabled={!!busy} onclick={ask}>{busy === 'ask' ? 'Checking…' : "Ask What's Missing"}</button>
		<button
			type="button"
			class={btn}
			style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan);"
			disabled={!!busy}
			onclick={finalize}>{busy === 'finalize' ? 'Finalizing…' : 'Finalize'}</button
		>
		<span class="flex-1"></span>
		{#if confirmDiscard}
			<button type="button" class={btn} style="border-color: var(--color-tron-red); color: var(--color-tron-red);" disabled={!!busy} onclick={discard}>
				{busy === 'discard' ? 'Discarding…' : 'Confirm Discard'}
			</button>
			<button type="button" class={btn} disabled={!!busy} onclick={() => (confirmDiscard = false)}>Keep</button>
		{:else}
			<button type="button" class={btn} disabled={!!busy} onclick={() => (confirmDiscard = true)}>Discard</button>
		{/if}
	</section>
{/if}
