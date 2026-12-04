<script lang="ts">
	// Fullscreen tablet strip: the two square Restart buttons sit together in the
	// middle of the band, away from the Capture bars at the screen edges, with
	// their station names on the outside. Each must be held for HOLD_MS: a red
	// fill rises from the bottom while held and drains if let go early, and the
	// restart is sent only when the fill reaches the top. Letting go early shakes
	// the button so a tap shows it wants a hold (2026-12-04).
	import { restartStationAgent } from './cv-station-restart';

	type Station = { _id: string; name: string; hostname: string };
	let { stations }: { stations: Station[] } = $props();

	const HOLD_MS = 3000;

	const left = $derived(stations.find((s) => s.name === 'CV Station 1') ?? null);
	const right = $derived(stations.find((s) => s.name === 'CV Station 2') ?? null);

	let busy = $state<Record<string, boolean>>({});
	let holding = $state<Record<string, boolean>>({});
	let shaking = $state<Record<string, boolean>>({});
	let result = $state<Record<string, { ok: boolean; text: string }>>({});
	const timers: Record<string, ReturnType<typeof setTimeout>> = {};
	const shakeTimers: Record<string, ReturnType<typeof setTimeout>> = {};

	function startHold(s: Station) {
		if (busy[s._id] || holding[s._id]) return;
		holding[s._id] = true;
		delete result[s._id];
		timers[s._id] = setTimeout(() => {
			holding[s._id] = false;
			restart(s);
		}, HOLD_MS);
	}

	function cancelHold(s: Station) {
		clearTimeout(timers[s._id]);
		holding[s._id] = false;
	}

	// Released before the fill reached the top: cancel and shake.
	function releaseEarly(s: Station) {
		if (!holding[s._id]) return;
		cancelHold(s);
		clearTimeout(shakeTimers[s._id]);
		shaking[s._id] = false;
		requestAnimationFrame(() => {
			shaking[s._id] = true;
			shakeTimers[s._id] = setTimeout(() => (shaking[s._id] = false), 400);
		});
	}

	async function restart(s: Station) {
		if (busy[s._id]) return;
		busy[s._id] = true;
		try {
			await restartStationAgent(s._id, s.hostname);
			result[s._id] = { ok: true, text: 'Restart Sent' };
		} catch (e) {
			result[s._id] = {
				ok: false,
				text: `Restart Failed: ${e instanceof Error ? e.message : String(e)}`
			};
		} finally {
			busy[s._id] = false;
		}
	}

	$effect(() => () => {
		Object.values(timers).forEach(clearTimeout);
		Object.values(shakeTimers).forEach(clearTimeout);
	});
</script>

{#snippet square(s: Station)}
	<button
		type="button"
		aria-label="Hold To Restart {s.name}"
		onpointerdown={() => startHold(s)}
		onpointerup={() => releaseEarly(s)}
		onpointerleave={() => cancelHold(s)}
		onpointercancel={() => cancelHold(s)}
		oncontextmenu={(e) => e.preventDefault()}
		disabled={busy[s._id]}
		class="relative aspect-square h-full shrink-0 touch-none select-none overflow-hidden rounded-lg border-4 border-[var(--color-tron-red,#ff3366)] font-bold text-[var(--color-tron-red,#ff3366)] disabled:opacity-50 {shaking[s._id] ? 'hold-shake' : ''}"
	>
		<!-- The hold meter: rises over HOLD_MS while held, drains fast on release. -->
		<span
			aria-hidden="true"
			class="absolute inset-x-0 bottom-0 bg-[var(--color-tron-red,#ff3366)]"
			style="height:{holding[s._id] || busy[s._id] ? '100%' : '0%'};transition:height {holding[s._id] ? HOLD_MS : 200}ms linear"
		></span>
		<span
			class="relative flex flex-col items-center justify-center leading-tight {holding[s._id] || busy[s._id] ? 'text-white' : ''}"
		>
			{#if busy[s._id]}
				<span class="text-2xl">Restarting</span>
			{:else}
				<span class="text-sm">Hold To</span>
				<span class="text-2xl">Restart</span>
			{/if}
		</span>
	</button>
{/snippet}

{#snippet label(s: Station, text: string, alignRight: boolean)}
	<div class="flex min-w-0 flex-col justify-center gap-1 {alignRight ? 'items-end text-right' : ''}">
		<span class="text-2xl font-semibold text-white">{text}</span>
		{#if result[s._id]}
			<span
				class="text-sm"
				style="color:{result[s._id].ok
					? 'var(--color-tron-green,#39ff14)'
					: 'var(--color-tron-red,#ff3366)'}"
			>
				{result[s._id].text}
			</span>
		{/if}
	</div>
{/snippet}

<div class="flex h-full min-h-0 items-stretch justify-center gap-16 py-2">
	{#if left}
		<div class="flex h-full min-w-0 items-stretch gap-4">
			{@render label(left, 'CV Station 1', true)}
			{@render square(left)}
		</div>
	{/if}
	{#if right}
		<div class="flex h-full min-w-0 items-stretch gap-4">
			{@render square(right)}
			{@render label(right, 'CV Station 2', false)}
		</div>
	{/if}
</div>

<style>
	.hold-shake {
		animation: hold-shake 400ms ease-in-out;
	}
	@keyframes hold-shake {
		0%, 100% { transform: translateX(0); }
		20% { transform: translateX(-8px); }
		40% { transform: translateX(8px); }
		60% { transform: translateX(-5px); }
		80% { transform: translateX(5px); }
	}
</style>
