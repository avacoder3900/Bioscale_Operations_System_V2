<script lang="ts">
	/**
	 * Teach: two sub-tabs (STEP-PROGRAM-1 §10). Library is the animation library
	 * (the Teach page at /teach and its move set / sequence editors, unchanged);
	 * Step Programs is the experimental Robot Arm Mode's program list and editor.
	 * Same pill pattern as calibrate/+layout.svelte.
	 */
	import type { Snippet } from 'svelte';
	import { page } from '$app/state';
	import { stepTextStyle } from '$lib/components/step-program/text-sizes';

	let { children }: { children: Snippet } = $props();

	const BASE = '/manufacturing/cart-mfg/robot-arm/teach';
	const STEP_PROGRAMS = `${BASE}/step-programs`;
	const path = $derived(page.url.pathname.replace(/\/+$/, ''));
	const onStepPrograms = $derived(path === STEP_PROGRAMS || path.startsWith(`${STEP_PROGRAMS}/`));
	const onLibrary = $derived(path === BASE || path.startsWith(`${BASE}/moveset/`) || path.startsWith(`${BASE}/sequence/`));
	const subtabs = $derived([
		{ href: BASE, label: 'Library', active: onLibrary },
		{ href: STEP_PROGRAMS, label: 'Step Programs', active: onStepPrograms }
	]);
	const textStyle = stepTextStyle();
</script>

<div class="space-y-3" style={textStyle}>
	<div class="flex flex-wrap items-center gap-2">
		{#each subtabs as t (t.href)}
			<a
				href={t.href}
				class="rounded-full border px-2.5 py-0.5 text-[length:var(--sp-tabs-button)] font-medium transition-colors
					{t.active
					? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)]'
					: 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]'}"
				aria-current={t.active ? 'page' : undefined}
			>
				{t.label}
			</a>
		{/each}
	</div>
	{@render children()}
</div>
