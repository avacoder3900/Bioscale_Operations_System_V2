<script lang="ts">
	// The arm line's rack page (../RackStudio.svelte, the arm copy of the Deck Calibration Studio).
	import RackStudio from '../RackStudio.svelte';
	let { data } = $props();
</script>

<RackStudio {data} />
