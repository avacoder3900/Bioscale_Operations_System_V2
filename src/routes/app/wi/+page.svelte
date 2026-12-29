<script lang="ts">
	let { data }: { data: any } = $props();
</script>

{#if !data.wi}
	<p class="app-muted">No work instruction has been imported.</p>
{:else}
	<div class="flex flex-col gap-3">
		<div>
			<h2 class="font-bold">{data.wi.title}</h2>
			<p class="app-muted">{data.wi.documentNumber} · v{data.wi.currentVersion}</p>
		</div>

		<ul class="flex flex-col gap-2">
			{#each data.wi.sections as section (section.id)}
				<li>
					<a class="app-row" href="/app/wi/{section.id}">
						<span class="min-w-0">
							<span class="block truncate font-semibold">{section.label}</span>
							{#if section.title}<span class="app-muted block truncate">{section.title}</span>{/if}
						</span>
						<span class="app-muted shrink-0">{section.steps} {section.steps === 1 ? 'Step' : 'Steps'}</span>
					</a>
				</li>
			{/each}
		</ul>
	</div>
{/if}
