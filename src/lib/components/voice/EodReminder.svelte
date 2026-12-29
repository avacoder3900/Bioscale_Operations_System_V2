<script lang="ts">
	// Hub PRD 06 R46: one line on /list for a person on the EOD roster who sent no
	// end-of-day note for the previous working day. No email, no blocking.
	// Self-contained: reads GET /api/list-voice/eod-reminder; renders nothing otherwise.
	import { onMount } from 'svelte';

	let message = $state<string | null>(null);

	onMount(async () => {
		try {
			const res = await fetch('/api/list-voice/eod-reminder');
			if (!res.ok) return;
			const out = await res.json();
			message = out?.show ? (out.message ?? null) : null;
		} catch {
			message = null;
		}
	});
</script>

{#if message}
	<p class="text-sm" style="color: var(--color-tron-orange, #f59e0b);" role="status">
		{message}
		<a class="underline decoration-dotted" href="/list/voice/checkin">Check-In</a>
	</p>
{/if}
