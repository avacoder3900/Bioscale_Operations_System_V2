<script lang="ts">
	// Morning review in the phone app (hub PRD 30 R15): the same review as /list/morning, laid out for a 390 px screen.
	import MorningReview from '$lib/components/list/MorningReview.svelte';

	let { data } = $props();
</script>

<MorningReview {data} app />
