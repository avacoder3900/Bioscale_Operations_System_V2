<script lang="ts">
	// Title, output, owner and distance of a goal: used for New Goal and for Edit (hub PRD 24 R6, R10).
	import { GOAL_NOTE_MAX, GOAL_OUTPUT_MAX, GOAL_TITLE_MAX, HORIZONS, HORIZON_LABEL, type Horizon } from '$lib/shared/goals';
	import { btn, btnPrimary, field, personName, type Person } from './list-client';
	import { OUTPUT_REASON_REQUIRED, wordCount, wordsAdvised, WARN_STYLE, type GoalFormProblem, type GoalFormValues } from './goals-client';

	let {
		people = [],
		initial = {},
		showHorizon = true,
		reasonForOutput = false,
		submitLabel = 'Save',
		onsubmit,
		oncancel
	}: {
		people?: Person[];
		initial?: Partial<GoalFormValues>;
		/** New Goal picks a distance; Edit leaves it to Move To. */
		showHorizon?: boolean;
		/** The goal has been in Now: a changed output needs a reason (PRD 22 R20). The field also appears when the server asks for one. */
		reasonForOutput?: boolean;
		submitLabel?: string;
		/** Saves; returns the message to show when the server refuses, else null. */
		onsubmit: (values: GoalFormValues) => Promise<GoalFormProblem>;
		oncancel?: () => void;
	} = $props();

	// svelte-ignore state_referenced_locally
	let title = $state(initial.title ?? '');
	// svelte-ignore state_referenced_locally
	let output = $state(initial.output ?? '');
	// svelte-ignore state_referenced_locally
	let ownerId = $state(initial.ownerId ?? '');
	// svelte-ignore state_referenced_locally
	let horizon = $state<Horizon>(initial.horizon ?? 'next');
	let reason = $state('');
	let serverAsked = $state(false);
	const outputChanged = $derived(output.trim() !== (initial.output ?? '').trim());
	const askReason = $derived(outputChanged && (reasonForOutput || serverAsked));
	let busy = $state(false);
	let problem = $state<string | null>(null);
	const words = $derived(wordCount(title));
	const label = 'tron-text-muted block text-xs';

	async function save(e: SubmitEvent) {
		e.preventDefault();
		if (busy || !title.trim() || (askReason && !reason.trim())) return;
		busy = true;
		const res = await onsubmit({ title: title.trim(), output: output.trim(), ownerId, horizon, reason: askReason ? reason.trim() : '' });
		if (res?.code === OUTPUT_REASON_REQUIRED) serverAsked = true;
		problem = res?.error ?? null;
		busy = false;
	}
</script>

<form class="space-y-2" onsubmit={save} data-goal-form>
	<label class={label}>
		<span class="flex flex-wrap items-baseline justify-between gap-2">
			<span>Title</span>
			<span data-word-count style={words > 0 && !wordsAdvised(words) ? WARN_STYLE : ''}>{words} {words === 1 ? 'Word' : 'Words'} · 3 To 9 Words</span>
		</span>
		<input class={field} type="text" maxlength={GOAL_TITLE_MAX} bind:value={title} autocomplete="off" required data-field="title" />
	</label>
	<label class={label}>Output
		<textarea class="{field} py-2" rows="3" maxlength={GOAL_OUTPUT_MAX} bind:value={output} data-field="output"></textarea>
	</label>
	{#if askReason}
		<label class={label}>Reason For The Change
			<textarea class="{field} py-2" rows="2" maxlength={GOAL_NOTE_MAX} bind:value={reason} required data-field="reason"></textarea>
		</label>
	{/if}
	<div class="grid grid-cols-2 gap-2">
		<label class={label}>Owner
			<select class={field} bind:value={ownerId} required data-field="owner">
				<option value="" disabled>Owner</option>
				{#each people as p (p._id)}
					<option value={p._id}>{personName(p)}</option>
				{/each}
			</select>
		</label>
		{#if showHorizon}
			<label class={label}>Distance
				<select class={field} bind:value={horizon} data-field="horizon">
					{#each HORIZONS as h (h)}
						<option value={h}>{HORIZON_LABEL[h]}</option>
					{/each}
				</select>
			</label>
		{/if}
	</div>
	{#if problem}<p class="break-words text-sm" style="color: var(--color-tron-red);" role="alert" data-goal-error>{problem}</p>{/if}
	<div class="flex flex-wrap gap-2">
		<button type="submit" class={btnPrimary} disabled={busy || !title.trim() || (askReason && !reason.trim())}>{submitLabel}</button>
		{#if oncancel}<button type="button" class={btn} onclick={oncancel}>Cancel</button>{/if}
	</div>
</form>
