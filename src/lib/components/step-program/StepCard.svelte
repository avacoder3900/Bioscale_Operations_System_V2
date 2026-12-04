<script lang="ts">
	/**
	 * One step of a Step Program on the Teach page (STEP-PROGRAM-1 §10): its label,
	 * the number boxes for its editable values, its signal partner on the other
	 * track, its check issues, and the structure buttons. An ifDecision shows its
	 * Fill and Skip branches as nested cards.
	 */
	import type { CheckIssue, Step } from '$lib/step-program/types';
	import StepCard from './StepCard.svelte';
	import { editableFields, stepAnchor, stepDetail, type EditTrack, type SignalRef, type StructureOp } from './step-view';

	interface Props {
		step: Step;
		track: EditTrack;
		/** Current value of a field (edited or saved). */
		valueOf: (track: EditTrack, stepId: string, path: string, saved: number) => number | string;
		/** integer: the field takes whole numbers only (a fraction counts as not a number). */
		onvalue: (track: EditTrack, stepId: string, path: string, saved: number, raw: string, integer: boolean) => void;
		isEdited: (track: EditTrack, stepId: string, path: string) => boolean;
		signals: Map<string, { signals: SignalRef[]; waits: SignalRef[] }>;
		issues: Map<string | null, CheckIssue[]>;
		errorIds: Set<string>;
		/** The issues that are errors (the rest of a step's issues are warnings). */
		errorIssues: Set<CheckIssue>;
		/** Structure buttons shown (OT-2 and Arm tracks, not Safe Stop). */
		structural: boolean;
		/** Values and structure locked (archived, a request in flight, or unsaved values for structure). */
		valuesLocked: boolean;
		structureLocked: boolean;
		onstructure: (op: StructureOp, track: 'ot2' | 'arm', stepId: string, extra?: Record<string, string>) => void;
	}

	let { step, track, valueOf, onvalue, isEdited, signals, issues, errorIds, errorIssues, structural, valuesLocked, structureLocked, onstructure }: Props = $props();

	const fields = $derived(editableFields(step));
	const stepIssues = $derived(issues.get(step.id) ?? []);
	const hasError = $derived(errorIds.has(step.id));
	const TRACK_NAME: Record<string, string> = { ot2: 'OT-2', arm: 'Arm' };

	const partners = $derived.by(() => {
		if (step.type === 'signal') return { kind: 'Signal', name: step.name, refs: signals.get(step.name)?.waits ?? [] };
		if (step.type === 'waitFor') return { kind: 'Wait For', name: step.name, refs: signals.get(step.name)?.signals ?? [] };
		return null;
	});

	let inserting = $state<null | 'insertPause' | 'insertNote' | 'insertDelay'>(null);
	let insertText = $state('');
	let insertSeconds = $state(1);

	function submitInsert() {
		if (!inserting || track === 'safeStop') return;
		const extra: Record<string, string> =
			inserting === 'insertDelay' ? { seconds: String(insertSeconds) } : inserting === 'insertPause' ? { message: insertText } : { text: insertText };
		onstructure(inserting, track, step.id, extra);
		inserting = null;
		insertText = '';
	}

	const btn =
		'rounded border border-[var(--color-tron-border)] px-1.5 py-0.5 text-[length:var(--sp-detail-step-button)] hover:border-[var(--color-tron-cyan)] disabled:opacity-40';
</script>

<div id={stepAnchor(step.id)}
	class="scroll-mt-24 rounded border p-2 space-y-1.5 {hasError ? 'border-red-500/60 bg-red-900/10' : stepIssues.length ? 'border-amber-500/50 bg-amber-900/10' : 'border-[var(--color-tron-border)] bg-black/20'}
		{step.type === 'signal' || step.type === 'waitFor' ? 'border-l-4 border-l-[var(--color-tron-cyan)]' : ''}">
	<div class="flex flex-wrap items-baseline justify-between gap-x-2">
		<div class="min-w-0">
			<span class="text-[length:var(--sp-detail-step-label)] font-semibold" style="color: var(--color-tron-text)">{step.label}</span>
			{#if stepDetail(step)}<span class="ml-1 text-[length:var(--sp-detail-step-detail)]" style="color: var(--color-tron-text-secondary)">{stepDetail(step)}</span>{/if}
		</div>
		<span class="font-mono text-[length:var(--sp-detail-step-type)] opacity-60" style="color: var(--color-tron-text-secondary)" title={step.id}>{step.type}</span>
	</div>

	{#if partners}
		<div class="flex flex-wrap items-center gap-1 text-[length:var(--sp-detail-signal)]">
			<span class="rounded bg-[var(--color-tron-cyan)]/15 px-1.5 py-0.5 font-semibold text-[var(--color-tron-cyan)]">{partners.kind} <span class="font-mono">{partners.name}</span></span>
			{#each partners.refs as r (r.stepId)}
				<a href={`#${stepAnchor(r.stepId)}`} class="rounded border border-[var(--color-tron-cyan)]/40 px-1.5 py-0.5 hover:underline" style="color: var(--color-tron-text-secondary)">
					{partners.kind === 'Signal' ? '→' : '←'} {TRACK_NAME[r.track]} · {r.label}
				</a>
			{:else}
				<span class="text-red-300">{partners.kind === 'Signal' ? 'No Waiter' : 'No Signal'}</span>
			{/each}
		</div>
	{/if}

	{#if fields.length}
		<div class="flex flex-wrap gap-2">
			{#each fields as f (f.path)}
				<label class="flex flex-col text-[length:var(--sp-detail-field-label)]" style="color: var(--color-tron-text-secondary)">
					{f.label}
					<input type="number" step={f.integer ? '1' : 'any'} disabled={valuesLocked}
						value={valueOf(track, step.id, f.path, f.value)}
						oninput={(e) => onvalue(track, step.id, f.path, f.value, (e.currentTarget as HTMLInputElement).value, f.integer)}
						class="w-28 rounded border bg-black/30 px-1.5 py-0.5 font-mono text-[length:var(--sp-detail-field-value)] disabled:opacity-50
							{isEdited(track, step.id, f.path) ? 'border-[var(--color-tron-cyan)]' : 'border-[var(--color-tron-border)]'}"
						style="color: var(--color-tron-text)" />
				</label>
			{/each}
		</div>
	{/if}

	{#each stepIssues as i, n (n)}
		<p class="text-[length:var(--sp-detail-step-detail)] {errorIssues.has(i) ? 'text-red-300' : 'text-amber-300'}"><span class="font-mono">{i.rule}</span> {i.message}</p>
	{/each}

	{#if structural && track !== 'safeStop'}
		{@const t = track}
		<div class="flex flex-wrap gap-1" style="color: var(--color-tron-text-secondary)">
			<button type="button" class={btn} disabled={structureLocked} onclick={() => onstructure('moveUp', t, step.id)}>Move Up</button>
			<button type="button" class={btn} disabled={structureLocked} onclick={() => onstructure('moveDown', t, step.id)}>Move Down</button>
			<button type="button" class="{btn} hover:border-red-500 hover:text-red-300" disabled={structureLocked} onclick={() => onstructure('delete', t, step.id)}>Delete Step</button>
			<button type="button" class={btn} disabled={structureLocked} onclick={() => { inserting = 'insertPause'; insertText = ''; }}>Insert Pause</button>
			<button type="button" class={btn} disabled={structureLocked} onclick={() => { inserting = 'insertNote'; insertText = ''; }}>Insert Note</button>
			<button type="button" class={btn} disabled={structureLocked} onclick={() => { inserting = 'insertDelay'; insertSeconds = 1; }}>Insert Delay</button>
		</div>
		{#if inserting}
			<form class="flex flex-wrap items-center gap-1 text-[length:var(--sp-detail-field-label)]" style="color: var(--color-tron-text-secondary)"
				onsubmit={(e) => { e.preventDefault(); submitInsert(); }}>
				{#if inserting === 'insertDelay'}
					<label class="flex items-center gap-1">Seconds (s)
						<input type="number" min="0.1" max="3600" step="any" required bind:value={insertSeconds}
							class="w-24 rounded border border-[var(--color-tron-border)] bg-black/30 px-1.5 py-0.5 font-mono text-[length:var(--sp-detail-field-value)]" style="color: var(--color-tron-text)" />
					</label>
				{:else}
					<label class="flex items-center gap-1">{inserting === 'insertPause' ? 'Pause Message' : 'Note Text'}
						<input required maxlength="200" bind:value={insertText}
							class="w-56 rounded border border-[var(--color-tron-border)] bg-black/30 px-1.5 py-0.5 text-[length:var(--sp-detail-field-value)]" style="color: var(--color-tron-text)" />
					</label>
				{/if}
				<button type="submit" class="{btn} border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]" disabled={structureLocked}>Add</button>
				<button type="button" class={btn} onclick={() => (inserting = null)}>Cancel</button>
			</form>
		{/if}
	{/if}

	{#if step.type === 'ifDecision'}
		<div class="grid grid-cols-1 gap-2 pt-1 xl:grid-cols-2">
			{#each [{ name: 'Fill', list: step.fill }, { name: 'Skip', list: step.skip }] as branch (branch.name)}
				<div class="space-y-1.5 rounded border border-dashed border-[var(--color-tron-border)] p-1.5">
					<div class="text-[length:var(--sp-detail-step-detail)] font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">{branch.name}</div>
					{#each branch.list as s (s.id)}
						<StepCard step={s} {track} {valueOf} {onvalue} {isEdited} {signals} {issues} {errorIds} {errorIssues} {structural} {valuesLocked} {structureLocked} {onstructure} />
					{/each}
				</div>
			{/each}
		</div>
	{/if}
</div>
