<script lang="ts">
	// Morning review, desktop view (hub PRD 30 R16). The review itself is one component, shared with the phone app's /app/review.
	import MorningReview from '$lib/components/list/MorningReview.svelte';

	let { data } = $props();
</script>

<MorningReview {data} />
