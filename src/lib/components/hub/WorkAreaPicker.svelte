<script lang="ts">
	/**
	 * Work-area picker (PRD 11 R1, R3, §8): five options, one line saying what a session
	 * in that area will have, and a suggestion from the item's tags when the area is None.
	 * Self-contained: it only changes `value`; the parent saves it (PATCH the item) or
	 * sends it with the spawn request.
	 *
	 *   <WorkAreaPicker bind:value={edit.workArea} tags={item.tags} />
	 *   <WorkAreaPicker bind:value={area} tags={item.tags} allowed={data.allowedWorkAreas} onchange={save} />
	 *
	 * Props
	 *   value     the area, bindable. Anything that is not an area shows as None.
	 *   tags      the item's tags, for the suggestion (R3). Never applied on its own.
	 *   allowed   areas this person may start a session in (from `allowedWorkAreas(user)`
	 *             on the server). Omit when the picker only labels the item: every area
	 *             can then be chosen and the server check decides at spawn.
	 *   disabled  read-only.
	 *   onchange  called with the new area after the person picks one.
	 */
	import {
		WORK_AREAS,
		WORK_AREA_LABEL,
		WORK_AREA_PERMISSION,
		WORK_AREA_SUMMARY,
		isWorkArea,
		suggestWorkArea,
		type WorkArea
	} from './work-areas';

	let {
		value = $bindable('none'),
		tags = [],
		allowed = null,
		disabled = false,
		id = 'work-area',
		onchange
	}: {
		value?: string;
		tags?: readonly string[];
		allowed?: readonly string[] | null;
		disabled?: boolean;
		id?: string;
		onchange?: (area: WorkArea) => void;
	} = $props();

	const current = $derived<WorkArea>(isWorkArea(value) ? value : 'none');
	const canPick = (a: WorkArea) => allowed === null || allowed.includes(a);
	const suggestion = $derived(current === 'none' ? suggestWorkArea(tags) : null);
	const blocked = $derived(!canPick(current));

	function pick(a: WorkArea) {
		if (disabled || a === current || !canPick(a)) return;
		value = a;
		onchange?.(a);
	}
</script>

<div class="space-y-2">
	<div {id} role="radiogroup" aria-label="Work Area" class="flex flex-wrap gap-2">
		{#each WORK_AREAS as a (a)}
			{@const selected = a === current}
			{@const locked = !canPick(a)}
			<button
				type="button"
				role="radio"
				aria-checked={selected}
				disabled={disabled || locked}
				title={locked ? `Needs ${WORK_AREA_PERMISSION[a]}` : WORK_AREA_SUMMARY[a]}
				onclick={() => pick(a)}
				class="min-h-[44px] rounded border px-3 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40
					{selected
					? 'border-[var(--color-tron-cyan)] bg-[rgba(0,255,255,0.12)] text-[var(--color-tron-cyan)]'
					: 'border-[var(--color-tron-border)] text-[var(--color-tron-text-primary)] hover:border-[var(--color-tron-cyan)]'}"
			>
				{WORK_AREA_LABEL[a]}
			</button>
		{/each}
	</div>

	<p class="text-xs text-[var(--color-tron-text-secondary)]" aria-live="polite">{WORK_AREA_SUMMARY[current]}</p>

	{#if blocked}
		<p class="text-xs text-[var(--color-tron-red)]">
			You need {WORK_AREA_PERMISSION[current]} to start a session in this area.
		</p>
	{/if}

	{#if suggestion && !disabled && canPick(suggestion)}
		<p class="text-xs text-[var(--color-tron-text-secondary)]">
			Suggested from tags: {WORK_AREA_LABEL[suggestion]}
			<button
				type="button"
				class="ml-2 min-h-[32px] rounded border border-[var(--color-tron-border)] px-2 py-1 text-xs text-[var(--color-tron-cyan)] hover:border-[var(--color-tron-cyan)]"
				onclick={() => pick(suggestion)}
			>
				Use {WORK_AREA_LABEL[suggestion]}
			</button>
		</p>
	{/if}
</div>
