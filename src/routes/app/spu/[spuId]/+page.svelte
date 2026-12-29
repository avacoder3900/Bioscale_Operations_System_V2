<script lang="ts">
	import { enhance } from '$app/forms';

	let { data, form }: { data: any; form: any } = $props();

	let saving = $state(false);
	let issue = $state('');

	const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
</script>

<div class="flex flex-col gap-4">
	<a class="app-muted" href="/app/spu">‹ All Units</a>

	<div class="app-row">
		<span class="truncate text-lg font-bold">{data.spu.udi}</span>
		<span class="shrink-0 capitalize" class:servicing={data.spu.status === 'servicing'}>{data.spu.status}</span>
	</div>

	{#if form?.message}
		<p class="app-msg" role="status">{form.message}</p>
	{/if}
	{#if form?.error}
		<p class="app-msg error" role="alert">{form.error}</p>
	{/if}

	{#if data.openService}
		<section class="flex flex-col gap-1">
			<h2 class="font-bold">Open Service {data.openService.cycle ? `#${data.openService.cycle}` : ''}</h2>
			<p>{data.openService.issue}</p>
			{#if data.openService.initialTestPlan}
				<p class="app-muted whitespace-pre-wrap">{data.openService.initialTestPlan}</p>
			{/if}
			<p class="app-muted">{data.openService.openedBy ?? ''} {when(data.openService.openedAt)}</p>
		</section>
	{:else if data.spu.status !== 'retired' && data.canService}
		<form
			class="flex flex-col gap-3"
			method="POST"
			action="?/service"
			use:enhance={() => {
				saving = true;
				return async ({ result, update }) => {
					saving = false;
					if (result.type === 'success') issue = '';
					await update();
				};
			}}
		>
			<h2 class="font-bold">Send To Servicing</h2>
			<textarea class="app-input" name="issue" rows="3" placeholder="Issue" required bind:value={issue}></textarea>
			<textarea class="app-input" name="initialTestPlan" rows="2" placeholder="First Test Plan"></textarea>
			<button type="submit" class="app-btn app-btn-primary" disabled={saving || !issue.trim()}>{saving ? 'Sending' : 'Send To Servicing'}</button>
		</form>
	{/if}

	<a class="app-btn" href="/spu/{data.spu.id}">Open Full Page</a>
</div>

<style>
	.servicing {
		color: var(--color-tron-yellow);
		font-weight: 700;
	}
</style>
