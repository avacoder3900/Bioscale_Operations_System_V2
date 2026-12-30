<script lang="ts">
	/**
	 * Teleop recording on the Teach tab, under the conveyor belt (moved from
	 * Maintenance › Leader Arm, Alejandro 2026-11-04): record the follower
	 * while the operator drives the leader arm, stop it, then import the
	 * recording as poses / a move set (the clean-up page).
	 *
	 * The forms post to the Leader Arm page's own actions (startRecord, stop);
	 * use:enhance applies the result to this page's `form` and reloads it.
	 * Hide / Show, hidden by default (2026-12-04); a recording in progress
	 * always shows its Stop. Since 2026-12-04 it is the one Teleop card: the
	 * page's Follow Leader Arm posing (`posing`) sits above the recording and
	 * shows while following even when hidden. Teleop Sessions (the old arm
	 * session log, moved off History 2026-12-10) sits under the card with its
	 * own Hide / Show (2026-12-10), whatever this card's state. Heading renamed
	 * Teleop Controls (2026-12-10).
	 */
	import { enhance } from '$app/forms';
	import type { Snippet } from 'svelte';
	import { HideToggle } from '$lib/robot-arm/hide-toggle.svelte';
	import TeleopSessions from './TeleopSessions.svelte';

	let {
		active = null,
		armReachable = false,
		following = false,
		posing
	}: {
		/** The session holding the arm right now, if any (teleop / record / replay). */
		active?: { kind: string } | null;
		armReachable?: boolean;
		/** The follower is following the control arm (posing). */
		following?: boolean;
		/** Follow Leader Arm and, while following, Pose Name / Save / Done. */
		posing?: Snippet;
	} = $props();

	const CONTROL = '/manufacturing/cart-mfg/robot-arm/maintenance/control';
	const input = 'mt-1 w-full rounded border bg-black/40 px-2 py-1 text-[length:var(--teach-teleop-record-box,14px)]';
	const inputStyle = 'border-color: var(--color-tron-border); color: var(--color-tron-text)';
	const muted = 'color: var(--color-tron-text-secondary)';
	const panel = new HideToggle('robot-arm:teleop-panel-hidden');

	const recording = $derived(active?.kind === 'record');
</script>

<section class="rounded border p-3 sm:p-4" style="border-color: var(--color-tron-border); background: var(--color-tron-surface);">
	<div class="flex items-center justify-between gap-2">
		<h2 class="text-[length:var(--teach-teleop-record-heading,14px)] font-semibold tracking-wide" style="color: var(--color-tron-text)">Teleop Controls</h2>
		<div class="flex items-center gap-2">
			{#if !panel.hidden}
				<a href="/manufacturing/cart-mfg/robot-arm/maintenance/cleanup" class="text-[length:var(--teach-teleop-record-import-link,12px)] underline" style="color: var(--color-tron-cyan)">Import Recording</a>
			{/if}
			<button type="button" onclick={() => panel.toggle()} class="rounded border px-2 py-0.5 text-[length:var(--teach-teleop-record-hide-button,12px)]" style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)" aria-expanded={!panel.hidden}>{panel.hidden ? 'Show' : 'Hide'}</button>
		</div>
	</div>

	{#if posing && (following || !panel.hidden)}
		<div class="mt-2">{@render posing()}</div>
	{/if}

	{#if recording}
		<form method="POST" action="{CONTROL}?/stop" use:enhance class="mt-2 flex items-center justify-between gap-2 text-[length:var(--teach-teleop-record-button,12px)]">
			<span class="font-semibold" style="color: #fbbf24">● Recording</span>
			<button type="submit" class="rounded border px-3 py-1 text-[length:var(--teach-teleop-record-button,12px)] font-medium" style="border-color: #ef4444; color: #fca5a5">■ Stop Recording</button>
		</form>
	{:else if !panel.hidden}
		<form method="POST" action="{CONTROL}?/startRecord" use:enhance class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_5rem_6.5rem_auto] sm:items-end">
			<label class="block text-[length:var(--teach-teleop-record-label,12px)]" style={muted}>
				Name
				<input type="text" name="name" required maxlength="80" placeholder="e.g. movementtest1" class={input} style={inputStyle} />
			</label>
			<label class="block text-[length:var(--teach-teleop-record-label,12px)]" style={muted}>
				Rate (Hz)
				<input type="number" name="rate_hz" value="30" min="1" max="60" class={input} style={inputStyle} />
			</label>
			<label class="block text-[length:var(--teach-teleop-record-label,12px)]" style={muted}>
				Duration (s)
				<input type="number" name="duration_s" placeholder="Until Stopped" min="1" class={input} style={inputStyle} />
			</label>
			<button
				type="submit"
				disabled={!!active || !armReachable}
				title={!armReachable ? 'The arm is unreachable' : active ? 'Another session holds the arm' : 'Record the follower while you drive the leader arm'}
				class="rounded border px-3 py-1.5 text-[length:var(--teach-teleop-record-button,12px)] font-medium transition-colors hover:bg-[var(--color-tron-cyan)]/10 disabled:cursor-not-allowed disabled:opacity-40"
				style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)">● Start Recording</button
			>
		</form>
	{/if}
</section>

<TeleopSessions />
