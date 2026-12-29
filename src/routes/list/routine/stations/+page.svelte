<script lang="ts">
	import { enhance } from '$app/forms';

	let { data, form } = $props();

	const btn = 'inline-flex min-h-11 items-center rounded border border-[var(--color-tron-border)] px-3 text-sm font-semibold text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]';
	const btnPrimary = 'inline-flex min-h-11 items-center rounded bg-[var(--color-tron-cyan)] px-4 text-sm font-semibold text-black disabled:opacity-50';
	const field = 'w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-3 py-2 text-sm text-[var(--color-tron-text-primary)]';
	const card = 'space-y-3 rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-tertiary)] p-4';
	const labelCls = 'tron-text-muted block text-xs font-semibold';

	const stations = $derived(data.stations.filter((s: any) => s.rotation === 'one_per_person'));
	const others = $derived(data.stations.filter((s: any) => s.rotation !== 'one_per_person'));
	const who = (s: any) => (s.effectiveAllowed ? s.effectiveAllowed.join(', ') : 'Anyone');
</script>

<svelte:head><title>Stations</title></svelte:head>

<div class="space-y-5">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<h2 class="tron-text-primary text-2xl font-bold">Stations</h2>
		<a class={btn} href="/list/routine">Back To Routine Work</a>
	</div>

	{#if form?.error}
		<p class="rounded border border-red-500/50 bg-red-500/10 px-3 py-2 text-sm text-red-300" role="alert">{form.error}</p>
	{:else if form?.saved}
		<p class="rounded border border-green-500/50 bg-green-500/10 px-3 py-2 text-sm text-green-300" role="status">Saved.</p>
	{/if}

	{#if !data.stations.length}
		<p class="tron-text-muted text-sm">No stations yet. Run the workstation seed script to add them.</p>
	{:else}
		<section class={card} data-station-preview>
			<h3 class="tron-text-primary text-lg font-semibold">Next Working Day · {data.preview.dateKey}</h3>
			{#if !data.preview.rows.length}
				<p class="tron-text-muted text-sm">Nobody on the cleaning roster is available that day.</p>
			{:else}
				<ul class="space-y-1 text-sm">
					{#each data.preview.rows as r (r.stationId)}
						<li class="flex flex-wrap justify-between gap-2">
							<span class="tron-text-primary">{r.title}</span>
							<span class="tron-text-secondary">{r.username ?? 'Holding'}{r.carried ? ' · still open from before' : ''}</span>
						</li>
					{/each}
				</ul>
			{/if}
			{#if data.preview.unassigned.length}
				<p class="tron-text-muted text-sm">Not cleaned that day: {data.preview.unassigned.join(', ')}.</p>
			{/if}
		</section>

		<section class={card}>
			<h3 class="tron-text-primary text-lg font-semibold">Chemistry Bench</h3>
			{#if data.canEdit}
				<form method="POST" action="?/bench" use:enhance class="flex flex-wrap items-end gap-3">
					<label class="min-w-48 flex-1">
						<span class={labelCls}>Station</span>
						<select name="station" class={field}>
							<option value="" selected={data.chemistryBenchStation == null}>Not set</option>
							{#each stations as s (s.id)}
								<option value={s.stationNumber} selected={data.chemistryBenchStation === s.stationNumber}>{s.title}</option>
							{/each}
						</select>
					</label>
					<button type="submit" class={btnPrimary}>Save</button>
				</form>
			{:else}
				<p class="tron-text-secondary text-sm">{data.chemistryBenchStation == null ? 'Not set.' : `Workstation ${data.chemistryBenchStation}`}</p>
			{/if}
			<p class="tron-text-muted text-sm">
				{data.chemistryBenchStation == null
					? 'Not set, so every station is open to everyone.'
					: 'Only jacob, andres and rachel are given this station, unless the station lists its own people below.'}
			</p>
		</section>

		{#each [...stations, ...others] as s (s.id)}
			<section class={card} data-station={s.id}>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<h3 class="tron-text-primary text-lg font-semibold">{s.title}{s.label ? ` — ${s.label}` : ''}</h3>
					<span class="tron-text-muted text-xs">
						{s.rotation === 'one_per_person' ? 'One Per Person' : 'Everyone'} · {s.frequencyText} · {s.isActive ? 'On' : 'Off'}{s.isChemistryBench ? ' · Chemistry Bench' : ''}
					</span>
				</div>
				{#if data.canEdit}
					<form method="POST" action="?/save" use:enhance={() => async ({ update }) => update({ reset: false })} class="space-y-3">
						<input type="hidden" name="id" value={s.id} />
						<label class="block">
							<span class={labelCls}>Label</span>
							<input name="label" class={field} value={s.label ?? ''} maxlength="80" />
						</label>
						<label class="block">
							<span class={labelCls}>Instructions</span>
							<input name="instructions" class={field} value={s.instructions ?? ''} maxlength="1000" />
						</label>
						<label class="block">
							<span class={labelCls}>Checklist (one per line)</span>
							<textarea name="checklist" class={field} rows="5">{s.checklist.join('\n')}</textarea>
						</label>
						<label class="block">
							<span class={labelCls}>Photo Link (https)</span>
							<input name="photoUrl" class={field} value={s.photoUrl ?? ''} placeholder="https://" inputmode="url" />
						</label>
						{#if s.photoUrl}
							<img src={s.photoUrl} alt="{s.title} when clean" class="max-h-64 rounded border border-[var(--color-tron-border)]" loading="lazy" />
						{/if}
						{#if s.rotation === 'one_per_person'}
							<label class="block">
								<span class={labelCls}>Only These People (usernames, blank = {s.isChemistryBench ? 'chemistry bench people' : 'anyone'})</span>
								<input name="allowedUsernames" class={field} value={s.allowedUsernames.join(', ')} autocapitalize="none" />
							</label>
						{/if}
						<label class="flex min-h-11 items-center gap-2 text-sm">
							<input type="checkbox" name="isActive" class="h-5 w-5" checked={s.isActive} />
							<span class="tron-text-primary">On</span>
						</label>
						<button type="submit" class={btnPrimary}>Save</button>
					</form>
				{:else}
					{#if s.instructions}<p class="tron-text-primary text-sm">{s.instructions}</p>{/if}
					{#if s.checklist.length}
						<ul class="tron-text-primary list-disc space-y-1 pl-5 text-sm">
							{#each s.checklist as c, i (i)}<li>{c}</li>{/each}
						</ul>
					{/if}
					{#if s.photoUrl}
						<img src={s.photoUrl} alt="{s.title} when clean" class="max-h-64 rounded border border-[var(--color-tron-border)]" loading="lazy" />
					{/if}
					{#if s.rotation === 'one_per_person'}<p class="tron-text-muted text-sm">Who: {who(s)}</p>{/if}
				{/if}
			</section>
		{/each}
	{/if}
</div>
