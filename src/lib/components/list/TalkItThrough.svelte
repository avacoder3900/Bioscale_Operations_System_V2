<script lang="ts">
	// Hub PRD 30 R19, R22: the top of the Review screen. "Talk It Through" starts the session the review is talked
	// through in (the same second sign-in step as Spawn); then one small line while it is alive; nothing once the
	// draft is reviewed. While a session is alive the screen asks every 10 s whether its list changed.
	import { onDestroy } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { btn, btnPrimary, field } from '$lib/components/list/list-client';
	import { passkeysSupported, stepUpWithPasskey } from '$lib/passkeys/client';

	type Talk = { banner: 'talk' | 'starting' | 'running' | 'none'; sessionId: string | null; sessionName: string | null; remoteUrl: string | null; proposedAt: string | null; spawnEnabled: boolean; canSpawn: boolean };
	let { draftId, talk }: { draftId: string; talk: Talk } = $props();

	let busy = $state(false);
	let error = $state('');
	let askPassword = $state(false);
	let needPasskey = $state(false);
	let password = $state('');
	const live = $derived(talk.banner === 'starting' || talk.banner === 'running');
	const blocked = $derived(!talk.spawnEnabled ? 'Agent Sessions Are Switched Off' : !talk.canSpawn ? 'No Permission To Start Agent Sessions' : '');

	async function post(body: Record<string, unknown>) {
		const res = await fetch(`/api/list/morning/${encodeURIComponent(draftId)}/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
		return { status: res.status, data: await res.json().catch(() => ({})) };
	}

	async function start() {
		if (busy) return;
		busy = true;
		error = '';
		needPasskey = false;
		try {
			let r = await post(askPassword && password ? { password } : {});
			if (r.status === 403 && r.data?.code === 'STEP_UP_REQUIRED') {
				const methods: string[] = r.data.methods ?? [];
				if (r.data.hasPasskey && passkeysSupported()) {
					await stepUpWithPasskey();
					r = await post({});
				} else if (methods.includes('password') && !askPassword) {
					askPassword = true;
					return;
				} else if (!methods.includes('password')) {
					needPasskey = true;
					return;
				}
			}
			if (r.status >= 400) {
				error = r.data?.error ?? r.data?.message ?? `Request failed (${r.status}).`;
				return;
			}
			askPassword = false;
			await invalidateAll();
		} catch (e) {
			error = (e as Error)?.message || 'Could not start the session.';
		} finally {
			password = '';
			busy = false;
		}
	}

	// R22: poll while a session is alive; reload the page data when its state or its list changes.
	let timer: ReturnType<typeof setInterval> | null = null;
	async function poll() {
		try {
			const res = await fetch(`/api/list/morning/${encodeURIComponent(draftId)}/session`, { headers: { accept: 'application/json' } });
			if (!res.ok) return;
			const next = (await res.json())?.talk as Talk | undefined;
			if (next && (next.banner !== talk.banner || next.proposedAt !== talk.proposedAt || next.remoteUrl !== talk.remoteUrl)) await invalidateAll();
		} catch {
			// offline: the next tick tries again
		}
	}
	$effect(() => {
		if (live && !timer) timer = setInterval(poll, 10_000);
		else if (!live && timer) {
			clearInterval(timer);
			timer = null;
		}
	});
	onDestroy(() => {
		if (timer) clearInterval(timer);
	});
</script>

{#if talk.banner === 'talk'}
	<section class="space-y-2 rounded-lg border border-[var(--color-tron-cyan)] bg-[var(--color-tron-bg-secondary)] p-3" data-talk="talk">
		<form class="flex flex-wrap items-end gap-2" onsubmit={(e) => { e.preventDefault(); void start(); }}>
			{#if askPassword}
				<label class="min-w-0 flex-1 text-sm">
					<span class="tron-text-secondary">Re-Enter Your BIMS Password</span>
					<input class={field} type="password" autocomplete="current-password" bind:value={password} required />
				</label>
			{/if}
			<button type="submit" class="{btnPrimary} min-h-11 {askPassword ? '' : 'w-full'}" disabled={busy || !!blocked || (askPassword && !password)} data-talk-button>{busy ? 'Starting…' : 'Talk It Through'}</button>
		</form>
		{#if blocked}<p class="tron-text-secondary text-sm" role="status">{blocked}</p>{/if}
		{#if needPasskey}<a class="{btn} inline-flex min-h-11" href="/account#passkeys">Add A Passkey</a>{/if}
		{#if error}<p class="text-sm" style="color: #f87171;" role="alert">{error}</p>{/if}
	</section>
{:else if live}
	<p class="flex flex-wrap items-center gap-2 text-sm" data-talk={talk.banner} role="status">
		<span class="inline-block h-2 w-2 rounded-full bg-[var(--color-tron-cyan)]" aria-hidden="true"></span>
		<span class="tron-text-secondary">{talk.banner === 'running' ? 'Review Session Running' : 'Review Session Starting'}</span>
		{#if talk.remoteUrl}
			<a class="{btn} min-h-11" href={talk.remoteUrl} target="_blank" rel="noopener noreferrer" data-talk-open>Open</a>
		{:else if talk.sessionName}
			<span class="tron-text-primary break-all font-mono text-xs">{talk.sessionName}</span>
		{/if}
	</p>
{/if}
