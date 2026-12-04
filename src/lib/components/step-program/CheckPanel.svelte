<script lang="ts">
	/** The safety check of a Step Program (STEP-PROGRAM-1 §11): errors, warnings, each linking to its step, and the summary. */
	import type { CheckResult } from '$lib/step-program/types';
	import { stepAnchor } from './step-view';

	let { check }: { check: CheckResult } = $props();
	const secs = (s: number) => (s >= 100 ? s.toFixed(0) : s.toFixed(1));
</script>

<section class="rounded-lg border p-3 space-y-2 text-[length:var(--sp-detail-check)] {check.ok ? 'border-green-500/40 bg-green-900/10' : 'border-red-500/50 bg-red-900/10'}">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h3 class="font-bold uppercase tracking-wider" style="color: var(--color-tron-text-secondary)">Check</h3>
		<span class="rounded px-2 py-0.5 font-bold {check.ok ? 'bg-green-900/30 text-green-300' : 'bg-red-900/30 text-red-300'}">
			{check.ok ? 'Ok' : `${check.errors.length} Error${check.errors.length === 1 ? '' : 's'}`}
		</span>
	</div>
	<dl class="grid grid-cols-2 gap-x-4 gap-y-0.5 sm:grid-cols-4" style="color: var(--color-tron-text)">
		<div><dt style="color: var(--color-tron-text-secondary)">Tips</dt><dd class="font-mono">{check.summary.tipsWorstCase}</dd></div>
		<div><dt style="color: var(--color-tron-text-secondary)">Wax (µL)</dt><dd class="font-mono">{check.summary.waxNeededUl.toFixed(1)}</dd></div>
		<div><dt style="color: var(--color-tron-text-secondary)">OT-2 (s)</dt><dd class="font-mono">{secs(check.summary.plannedSeconds.ot2)}</dd></div>
		<div><dt style="color: var(--color-tron-text-secondary)">Arm (s)</dt><dd class="font-mono">{secs(check.summary.plannedSeconds.arm)}</dd></div>
	</dl>
	{#if check.errors.length}
		<div>
			<div class="font-semibold text-red-300">Errors</div>
			<ul class="space-y-0.5">
				{#each check.errors as i, n (n)}
					<li class="text-red-300">
						{#if i.stepId}<a href={`#${stepAnchor(i.stepId)}`} class="font-mono underline">{i.stepId}</a>{/if}
						<span class="font-mono opacity-70">{i.rule}</span> {i.message}
					</li>
				{/each}
			</ul>
		</div>
	{/if}
	{#if check.warnings.length}
		<div>
			<div class="font-semibold text-amber-300">Warnings</div>
			<ul class="space-y-0.5">
				{#each check.warnings as i, n (n)}
					<li class="text-amber-300">
						{#if i.stepId}<a href={`#${stepAnchor(i.stepId)}`} class="font-mono underline">{i.stepId}</a>{/if}
						<span class="font-mono opacity-70">{i.rule}</span> {i.message}
					</li>
				{/each}
			</ul>
		</div>
	{/if}
	<p class="opacity-60" style="color: var(--color-tron-text-secondary)">{check.checkerVersion} · {new Date(check.checkedAt).toLocaleString()}</p>
</section>
