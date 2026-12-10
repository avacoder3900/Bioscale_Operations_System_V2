<script lang="ts">
	/**
	 * Run tab ▸ Setup ▸ the Step Program run's own settings (STEP-PROGRAM-1, reworked 2026-12-07;
	 * the Run Mode toggle is gone since Step Program is the only mode, 2026-12-10). They sit
	 * inside the Setup form and are saved with the rest of Setup, on each change.
	 */
	import type { StepProgramPanelData } from './step-view';

	let { panel, robotId }: { panel: StepProgramPanelData; robotId: string | null } = $props();
	let cartCheck = $state<'live' | 'prefetched'>('live');
	$effect(() => {
		cartCheck = panel.options.cartCheck;
	});

	const box = 'rounded border border-[var(--color-tron-border)] bg-black/30 px-2 py-1.5 text-[length:var(--runmode-field-value)]';
</script>

{#if panel.available && robotId}
	<div class="flex flex-wrap items-center gap-x-6 gap-y-2">
		<label class="flex items-center gap-2 text-[length:var(--runmode-field-label)]" style="color: var(--color-tron-text-secondary)">
			Cart Check
			<select name="stepCartCheck" bind:value={cartCheck} class={box} style="color: var(--color-tron-text)">
				<option value="live">Live</option>
				<option value="prefetched">Pre-fetched</option>
			</select>
		</label>
		{#if cartCheck === 'prefetched'}
			<label class="flex items-center gap-2 text-[length:var(--runmode-field-label)]" style="color: var(--color-tron-text-secondary)">
				Snapshot Max Age (min)
				<input name="stepCartCheckMaxAgeMin" type="number" min="1" max="240" step="any" value={panel.options.cartCheckMaxAgeS / 60} required
					class="w-24 font-mono {box}" style="color: var(--color-tron-text)" />
			</label>
		{:else}
			<input type="hidden" name="stepCartCheckMaxAgeMin" value={panel.options.cartCheckMaxAgeS / 60} />
		{/if}
	</div>
{/if}
