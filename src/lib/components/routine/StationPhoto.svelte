<script lang="ts">
	// The reference photo of the clean state for a workstation cleaning item (hub PRD 14 §5 D1).
	// The checklist is already in the item's description; this adds the picture. Shows nothing
	// for items that are not a station, or a station with no photo.
	let { routine }: { routine: { kind: string; scheduleId: string } | null | undefined } = $props();

	let photo = $state<{ url: string; title: string } | null>(null);

	$effect(() => {
		const id = routine?.kind === 'cleaning' ? routine.scheduleId : null;
		photo = null;
		if (!id) return;
		let live = true;
		fetch(`/api/routine/stations/${encodeURIComponent(id)}`)
			.then((r) => (r.ok ? r.json() : null))
			.then((b) => {
				if (live && b?.station?.photoUrl) photo = { url: b.station.photoUrl, title: b.station.title };
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	});
</script>

{#if photo}
	<figure class="space-y-1" data-station-photo>
		<a href={photo.url} target="_blank" rel="noopener noreferrer">
			<img src={photo.url} alt="{photo.title} when clean" class="max-h-72 rounded border border-[var(--color-tron-border)]" loading="lazy" />
		</a>
		<figcaption class="tron-text-muted text-xs">How it looks when clean</figcaption>
	</figure>
{/if}
