<script lang="ts">
	import HeatShieldStrips from '$lib/components/heat-shield/HeatShieldStrips.svelte';

	let { data } = $props();
</script>

<svelte:head><title>Cut Heat Shields</title></svelte:head>

<HeatShieldStrips {data} />
