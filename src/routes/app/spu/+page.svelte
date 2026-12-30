<script lang="ts">
	import { deserialize, enhance } from '$app/forms';
	import ScanSheet from './ScanSheet.svelte';

	type Unit = { id: string; udi: string; status: string };

	let { data }: { data: { canService: boolean } } = $props();

	let scanning = $state(false);
	let unit = $state<Unit | null>(null);
	let msg = $state<{ ok: boolean; text: string } | null>(null);
	let formError = $state('');
	let typed = $state('');
	let issue = $state('');
	let looking = $state(false);
	let saving = $state(false);

	function openScanner() {
		msg = null;
		scanning = true;
	}

	async function lookup(raw: string) {
		const code = raw.trim();
		scanning = false;
		if (!code || looking) return;
		looking = true;
		msg = null;
		try {
			const body = new FormData();
			body.append('code', code);
			const res = await fetch('?/lookup', { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
			const result = deserialize(await res.text());
			if (result.type === 'success' && (result.data as any)?.spu) {
				unit = (result.data as any).spu as Unit;
				issue = '';
				formError = '';
				typed = '';
			} else if (result.type === 'failure') {
				msg = { ok: false, text: String((result.data as any)?.error ?? `No SPU Matches "${code}"`) };
				navigator.vibrate?.([80, 60, 80]);
			} else {
				msg = { ok: false, text: 'Could Not Look Up The SPU' };
			}
		} catch {
			msg = { ok: false, text: '⚠ Not Sent. No Connection.' };
		} finally {
			looking = false;
		}
	}

	function closeForm() {
		if (saving) return;
		unit = null;
	}
</script>

<div class="flex flex-col gap-4">
	{#if data.canService}
		<button type="button" class="app-btn app-btn-primary send" onclick={openScanner} disabled={looking}>
			<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M4 8h3l2-3h6l2 3h3v11H4zM12 10a3.5 3.5 0 100 7 3.5 3.5 0 000-7z" />
			</svg>
			<span>Send To Servicing</span>
		</button>

		{#if looking}
			<p class="app-muted" role="status">Looking Up</p>
		{/if}
		{#if msg}
			<p class="app-msg" class:error={!msg.ok} role={msg.ok ? 'status' : 'alert'}>{msg.text}</p>
		{/if}

		<form class="typed" onsubmit={(e) => { e.preventDefault(); const c = typed; typed = ''; void lookup(c); }}>
			<input class="app-input" bind:value={typed} placeholder="Type UDI" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Type UDI" />
			<button type="submit" class="app-btn" disabled={looking || !typed.trim()}>Find</button>
		</form>
	{:else}
		<p class="app-msg error" role="alert">No Permission To Send SPUs To Servicing</p>
	{/if}
</div>

{#if scanning}
	<ScanSheet onScan={lookup} onClose={() => (scanning = false)} />
{/if}

{#if unit}
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
	<div class="app-sheet-backdrop" onclick={(e) => { if (e.target === e.currentTarget) closeForm(); }}>
		<form
			class="app-sheet flex flex-col gap-3"
			method="POST"
			action="?/service"
			aria-label="Send To Servicing"
			use:enhance={() => {
				const sent = unit;
				saving = true;
				formError = '';
				return async ({ result }) => {
					saving = false;
					if (result.type === 'success') {
						unit = null;
						issue = '';
						msg = { ok: true, text: `${sent?.udi ?? 'SPU'} Sent To Servicing` };
						navigator.vibrate?.(60);
					} else if (result.type === 'failure') {
						formError = String((result.data as any)?.error ?? 'Not Sent');
					} else {
						formError = 'Not Sent';
					}
				};
			}}
		>
			<div class="app-row">
				<span class="truncate text-lg font-bold">{unit.udi}</span>
				<span class="shrink-0 capitalize">{unit.status}</span>
			</div>
			<input type="hidden" name="spuId" value={unit.id} />
			<textarea class="app-input" name="issue" rows="3" placeholder="Issue" required bind:value={issue}></textarea>
			<textarea class="app-input" name="initialTestPlan" rows="2" placeholder="First Test Plan"></textarea>
			{#if formError}
				<p class="app-msg error" role="alert">{formError}</p>
			{/if}
			<button type="submit" class="app-btn app-btn-primary" disabled={saving || !issue.trim()}>{saving ? 'Sending' : 'Send To Servicing'}</button>
			<button type="button" class="app-btn" onclick={closeForm} disabled={saving}>Cancel</button>
		</form>
	</div>
{/if}

<style>
	.send {
		gap: 0.6rem;
		width: 100%;
		min-height: 5.5rem;
		font-size: 1.25rem;
	}
	.typed {
		display: flex;
		gap: 0.5rem;
	}
</style>
