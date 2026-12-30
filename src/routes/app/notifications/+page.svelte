<script lang="ts">
	// Hub PRD 19 R18–R21: notifications for this device. Permission is asked only on Turn On.
	import { onMount } from 'svelte';

	type State = 'loading' | 'on' | 'off' | 'not_set_up' | 'blocked' | 'unsupported' | 'needs_install';
	const STATE_LABEL: Record<State, string> = {
		loading: 'Checking',
		on: 'On',
		off: 'Off',
		not_set_up: 'Not Set Up',
		blocked: 'Blocked In Settings',
		unsupported: 'Not Supported On This Browser',
		needs_install: 'Add To Home Screen First'
	};
	const KINDS = [
		{ id: 'assigned', label: 'On Your List' },
		{ id: 'session_ended', label: 'Session Finished' },
		{ id: 'session_stuck', label: 'Session Needs You' },
		{ id: 'review_ready', label: 'Review Ready' }
	];

	let status = $state<State>('loading');
	let publicKey = $state<string | null>(null);
	let endpoint = $state<string | null>(null);
	let kindsOff = $state<string[]>([]);
	let busy = $state(false);
	let message = $state<{ text: string; error: boolean } | null>(null);

	function deviceLabel(): string {
		const ua = navigator.userAgent;
		if (/iPhone/.test(ua)) return 'iPhone';
		if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
		if (/Android/.test(ua)) return 'Android';
		if (/Macintosh/.test(ua)) return 'Mac';
		if (/Windows/.test(ua)) return 'Windows';
		return 'Browser';
	}
	const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
	const isStandalone = () => (navigator as any).standalone === true || window.matchMedia('(display-mode: standalone)').matches;

	function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
		const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
		const raw = atob(b64);
		const out = new Uint8Array(new ArrayBuffer(raw.length));
		for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
		return out;
	}

	async function api(method: string, url: string, body?: unknown): Promise<any> {
		const res = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
		const out = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(out.error ?? `Could Not Save (${res.status})`);
		return out;
	}

	async function saveToServer(sub: PushSubscription) {
		const out = await api('POST', '/api/app/push/subscribe', { subscription: sub.toJSON(), deviceLabel: deviceLabel() });
		endpoint = sub.endpoint;
		kindsOff = out.device?.kindsOff ?? [];
	}

	async function refresh() {
		message = null;
		if (isIos() && !isStandalone()) return void (status = 'needs_install');
		if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return void (status = 'unsupported');
		try {
			const config = await api('GET', '/api/app/push/config');
			if (!config.enabled || !config.publicKey) return void (status = 'not_set_up');
			publicKey = config.publicKey;
			if (Notification.permission === 'denied') return void (status = 'blocked');
			const reg = await navigator.serviceWorker.getRegistration('/app/');
			const sub = reg ? await reg.pushManager.getSubscription() : null;
			if (sub && Notification.permission === 'granted') {
				await saveToServer(sub);
				status = 'on';
			} else {
				endpoint = null;
				status = 'off';
			}
		} catch (e) {
			status = 'off';
			message = { text: e instanceof Error ? e.message : 'No Connection', error: true };
		}
	}

	async function run(work: () => Promise<void>) {
		busy = true;
		message = null;
		try {
			await work();
		} catch (e) {
			message = { text: e instanceof Error ? e.message : 'No Connection', error: true };
		} finally {
			busy = false;
		}
	}

	const turnOn = () =>
		run(async () => {
			if (!publicKey) return;
			const permission = await Notification.requestPermission();
			if (permission === 'denied') return void (status = 'blocked');
			if (permission !== 'granted') return;
			const reg = await navigator.serviceWorker.register('/app/sw.js', { scope: '/app/', updateViaCache: 'none' });
			await navigator.serviceWorker.ready;
			const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
			await saveToServer(sub);
			status = 'on';
		});

	const turnOff = () =>
		run(async () => {
			const reg = await navigator.serviceWorker.getRegistration('/app/');
			const sub = reg ? await reg.pushManager.getSubscription() : null;
			const ep = sub?.endpoint ?? endpoint;
			if (ep) await api('DELETE', '/api/app/push/subscribe', { endpoint: ep });
			if (sub) await sub.unsubscribe();
			endpoint = null;
			kindsOff = [];
			status = 'off';
		});

	const sendTest = () =>
		run(async () => {
			const out = await api('POST', '/api/app/push/test');
			message = out.sent > 0 ? { text: 'Test Sent', error: false } : { text: 'Test Not Sent', error: true };
		});

	const toggleKind = (id: string) =>
		run(async () => {
			if (!endpoint) return;
			const next = kindsOff.includes(id) ? kindsOff.filter((k) => k !== id) : [...kindsOff, id];
			const out = await api('PATCH', '/api/app/push/subscribe', { endpoint, kindsOff: next });
			kindsOff = out.device?.kindsOff ?? next;
		});

	onMount(refresh);
</script>

<div class="flex flex-col gap-3">
	<h1 class="text-lg font-bold text-[var(--color-tron-text-primary)]">Notifications</h1>

	<div class="app-row" data-testid="push-state">
		<span>{STATE_LABEL[status]}</span>
	</div>

	{#if message}
		<div class="app-msg" class:error={message.error} role="status">{message.text}</div>
	{/if}

	{#if status === 'needs_install'}
		<ol class="flex flex-col gap-2">
			<li class="app-row">1. Tap Share</li>
			<li class="app-row">2. Tap Add To Home Screen</li>
		</ol>
	{:else if status === 'off'}
		<button type="button" class="app-btn app-btn-primary" disabled={busy} onclick={turnOn}>Turn On</button>
	{:else if status === 'on'}
		<div class="flex gap-2">
			<button type="button" class="app-btn app-btn-primary flex-1" disabled={busy} onclick={sendTest}>Send Test</button>
			<button type="button" class="app-btn flex-1" disabled={busy} onclick={turnOff}>Turn Off</button>
		</div>
		<div class="flex flex-col gap-2">
			{#each KINDS as kind (kind.id)}
				<label class="app-row">
					<span>{kind.label}</span>
					<input type="checkbox" role="switch" class="app-switch" checked={!kindsOff.includes(kind.id)} disabled={busy} onchange={() => toggleKind(kind.id)} />
				</label>
			{/each}
		</div>
	{/if}
</div>

<style>
	.app-switch {
		appearance: none;
		flex: none;
		width: 3rem;
		height: 1.75rem;
		border-radius: 1rem;
		background: var(--color-tron-bg-tertiary);
		border: 1px solid var(--color-tron-border);
		position: relative;
		transition: background 0.15s;
	}
	.app-switch::after {
		content: '';
		position: absolute;
		top: 0.15rem;
		left: 0.15rem;
		width: 1.3rem;
		height: 1.3rem;
		border-radius: 50%;
		background: var(--color-tron-text-secondary);
		transition: transform 0.15s;
	}
	.app-switch:checked {
		background: var(--color-tron-cyan);
		border-color: var(--color-tron-cyan);
	}
	.app-switch:checked::after {
		transform: translateX(1.25rem);
		background: #04121a;
	}
</style>
