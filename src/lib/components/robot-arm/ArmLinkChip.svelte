<script lang="ts">
	/**
	 * The arm Pi's link to the OT-2 (2026-11-06), on the robot bar of the Run tab
	 * and Stage Calibration: "Cable 58.0 ms" / "Wi-Fi 63.0 ms" when robot calls
	 * go through the arm Pi, "Queue" when they go through the Mongo queue (the
	 * reason on hover). First read from armLinkFor() in $lib/server/ot2-arm-link
	 * (the page load); since 2026-12-07 it re-reads GET /api/robot-arm/ot2-link?live=1
	 * every 3 s while the tab is visible, so the path and the latency stay current.
	 * The latency is the mean round trip of the Pi's robot calls in the last 10 s,
	 * or its last health probe when the robot was idle.
	 */
	import { onMount } from 'svelte';
	import type { ArmLinkView } from '$lib/server/ot2-arm-link';

	let { link }: { link: ArmLinkView | null } = $props();

	const POLL_MS = 3000;

	type Live = { usable: boolean; reason: string | null; active: 'cable' | 'lan' | null; latencyMs: number | null; latencyFrom: string };
	let live = $state<Live | null>(null);

	const usable = $derived(live ? live.usable : (link?.usable ?? false));
	const reason = $derived(live ? live.reason : (link?.reason ?? null));
	const active = $derived(live ? live.active : (link?.status?.active ?? null));
	const rtt = $derived(live ? live.latencyMs : active ? (link?.status?.[active]?.rtt_ms ?? null) : null);
	const rttFrom = $derived(live ? live.latencyFrom : 'last health probe');

	onMount(() => {
		// Setup's switch is off: every call uses the queue, nothing to watch.
		if (!link || !link.enabled) return;
		let stopped = false;
		let busy = false;
		const read = async () => {
			if (busy || stopped || document.hidden) return;
			busy = true;
			try {
				const q = new URLSearchParams({ live: '1' });
				if (link?.robotName) q.set('robot', link.robotName);
				const r = await fetch(`/api/robot-arm/ot2-link?${q}`, { cache: 'no-store' });
				if (r.ok && !stopped) live = (await r.json()) as Live;
			} catch {
				/* keep the last value */
			} finally {
				busy = false;
			}
		};
		const timer = setInterval(read, POLL_MS);
		const onVisible = () => {
			if (!document.hidden) read();
		};
		document.addEventListener('visibilitychange', onVisible);
		read();
		return () => {
			stopped = true;
			clearInterval(timer);
			document.removeEventListener('visibilitychange', onVisible);
		};
	});
</script>

{#if link}
	<span
		class="rounded border px-1.5 py-0.5 text-[length:var(--arm-text-tiny,10px)] font-semibold"
		style={usable ? 'border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)' : 'border-color: var(--color-tron-border); color: var(--color-tron-text-secondary)'}
		title={usable ? `Arm Pi → OT-2 over the ${active === 'cable' ? 'USB cable' : 'office Wi-Fi'}${rtt != null ? `, ${rttFrom}` : ''}` : (reason ?? '')}
	>
		{#if usable}
			{active === 'cable' ? 'Cable' : 'Wi-Fi'} {rtt != null ? `${rtt.toFixed(1)} ms` : ''}
		{:else}
			Queue
		{/if}
	</span>
{/if}
