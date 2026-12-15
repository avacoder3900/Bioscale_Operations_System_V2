<script lang="ts">
	import HeatShieldStrips from '$lib/components/heat-shield/HeatShieldStrips.svelte';

	let { data } = $props();
</script>

<svelte:head><title>Heat Shield Strips</title></svelte:head>

<HeatShieldStrips {data} />
