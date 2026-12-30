<script lang="ts">
	// Hub PRD 15: the phone app's own frame — a top bar, the page, a tab bar. No desktop header.
	import { page } from '$app/stores';
	import type { Snippet } from 'svelte';
	import appleIcon from '$lib/assets/app-icons/apple-touch-icon.png';

	let { children, data }: { children: Snippet; data: any } = $props();

	type Tab = { href: string; label: string; icon: string; dot?: boolean };
	const BASE_TABS: Tab[] = [
		{ href: '/app/tasks', label: 'Tasks', icon: 'M4 6l2 2 3-3M4 12l2 2 3-3M4 18l2 2 3-3M12 7h8M12 13h8M12 19h8' },
		{ href: '/app/inventory', label: 'Inventory', icon: 'M3 7l9-4 9 4-9 4-9-4zm0 0v10l9 4 9-4V7M12 11v10' },
		{ href: '/app/spu', label: 'SPU Service', icon: 'M5 4h14v16H5zM9 8h6M9 12h6M9 16h2' },
		{ href: '/app/wi', label: 'WI', icon: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h7' },
		{ href: '/app/scan', label: 'Scan', icon: 'M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M8 9v6M11 9v6M14 9v6M17 9v6' },
		{ href: '/app/agents', label: 'Agents', icon: 'M12 3v3M7 6h10v8H7zM4 10h3M17 10h3M9 18h6M10 14v4M14 14v4M10 10h.01M14 10h.01' }
	];

	// Hub PRD 30 R15: only a reviewer has the Review tab; the dot says a morning draft is waiting.
	const TABS = $derived<Tab[]>(
		data?.reviewer ? [...BASE_TABS, { href: '/app/review', label: 'Review', icon: 'M5 4h14v16H5zM9 9l2 2 4-4M9 15h6', dot: data?.reviewWaiting === true }] : BASE_TABS
	);

	const current = $derived(TABS.find((t) => $page.url.pathname === t.href || $page.url.pathname.startsWith(t.href + '/')));
</script>

<svelte:head>
	<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
	<link rel="manifest" href="/app/manifest.webmanifest" crossorigin="use-credentials" />
	<link rel="apple-touch-icon" href={appleIcon} />
	<meta name="apple-mobile-web-app-capable" content="yes" />
	<meta name="mobile-web-app-capable" content="yes" />
	<meta name="apple-mobile-web-app-title" content="BIMS" />
	<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
	<meta name="theme-color" content="#0a0a0f" />
</svelte:head>

<div class="app-frame">
	<header class="app-top">
		<span class="app-top-title">{current?.label ?? 'BIMS'}</span>
		<a href="/app/notifications" class="app-top-link" aria-current={$page.url.pathname === '/app/notifications' ? 'page' : undefined}>Notifications</a>
		<a href="/app/receive" class="app-top-link" style="margin-left: 0" aria-current={$page.url.pathname === '/app/receive' ? 'page' : undefined}>Receive</a>
		<span class="app-top-user">{data?.user?.username ?? ''}</span>
	</header>

	<div class="app-body">
		{@render children()}
	</div>

	<nav class="app-tabs" aria-label="Sections">
		{#each TABS as tab (tab.href)}
			<a href={tab.href} class="app-tab" class:active={current?.href === tab.href} aria-current={current?.href === tab.href ? 'page' : undefined}>
				<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
					<path d={tab.icon} />
				</svg>
				<span>{tab.label}</span>
				{#if tab.dot}<span class="app-tab-dot" aria-label="Waiting"></span>{/if}
			</a>
		{/each}
	</nav>
</div>

<style>
	.app-frame {
		min-height: 100dvh;
		max-width: 40rem;
		margin: 0 auto;
		display: flex;
		flex-direction: column;
		-webkit-tap-highlight-color: transparent;
	}
	.app-top {
		position: sticky;
		top: 0;
		z-index: 20;
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		padding: calc(env(safe-area-inset-top) + 0.75rem) calc(env(safe-area-inset-right) + 1rem) 0.75rem calc(env(safe-area-inset-left) + 1rem);
		background: var(--color-tron-bg-primary);
		border-bottom: 1px solid var(--color-tron-border);
	}
	.app-top-title {
		font-size: 1.25rem;
		font-weight: 700;
		color: var(--color-tron-text-primary);
	}
	.app-top-link {
		margin-left: auto;
		margin-right: 0.75rem;
		padding: 0.5rem 0;
		font-size: 0.8rem;
		color: var(--color-tron-cyan);
		text-decoration: none;
	}
	.app-top-user {
		font-size: 0.8rem;
		color: var(--color-tron-text-secondary);
	}
	.app-body {
		flex: 1;
		padding: 0.75rem calc(env(safe-area-inset-right) + 1rem) calc(env(safe-area-inset-bottom) + 5.5rem) calc(env(safe-area-inset-left) + 1rem);
	}
	.app-tabs {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		z-index: 30;
		display: grid;
		/* A column per tab, each as wide as its label plus an equal share of what is left. */
		grid-auto-flow: column;
		grid-auto-columns: auto;
		max-width: 40rem;
		margin: 0 auto;
		padding-bottom: env(safe-area-inset-bottom);
		background: var(--color-tron-bg-secondary);
		border-top: 1px solid var(--color-tron-border);
	}
	.app-tab {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.15rem;
		min-height: 3.5rem;
		font-size: 0.7rem;
		color: var(--color-tron-text-secondary);
		text-decoration: none;
	}
	.app-tab-dot {
		position: absolute;
		top: 0.45rem;
		left: calc(50% + 0.5rem);
		width: 0.5rem;
		height: 0.5rem;
		border-radius: 9999px;
		background: var(--color-tron-red);
	}
	.app-tab span {
		white-space: nowrap;
	}
	.app-tab.active {
		color: var(--color-tron-cyan);
	}

	/* Shared pieces for the app's pages. */
	:global(.app-input) {
		width: 100%;
		min-height: 2.75rem;
		padding: 0.6rem 0.8rem;
		font-size: 1rem; /* 16px: iOS does not zoom the page on focus */
		color: var(--color-tron-text-primary);
		background: var(--color-tron-bg-tertiary);
		border: 1px solid var(--color-tron-border);
		border-radius: 0.6rem;
		outline: none;
	}
	:global(.app-input:focus) {
		border-color: var(--color-tron-cyan);
	}
	:global(.app-row) {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		width: 100%;
		min-height: 3.25rem;
		padding: 0.6rem 0.8rem;
		text-align: left;
		color: var(--color-tron-text-primary);
		background: var(--color-tron-bg-card);
		border: 1px solid var(--color-tron-border);
		border-radius: 0.6rem;
		text-decoration: none;
	}
	:global(.app-row:active) {
		border-color: var(--color-tron-cyan);
	}
	:global(.app-btn) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 2.75rem;
		padding: 0.5rem 1rem;
		font-size: 1rem;
		font-weight: 600;
		color: var(--color-tron-text-primary);
		background: var(--color-tron-bg-tertiary);
		border: 1px solid var(--color-tron-border);
		border-radius: 0.6rem;
		text-decoration: none;
	}
	:global(.app-btn:disabled) {
		opacity: 0.5;
	}
	:global(.app-btn-primary) {
		color: #04121a;
		background: var(--color-tron-cyan);
		border-color: var(--color-tron-cyan);
	}
	:global(.app-btn-danger) {
		color: var(--color-tron-red);
		border-color: var(--color-tron-red);
	}
	:global(.app-muted) {
		color: var(--color-tron-text-secondary);
		font-size: 0.85rem;
	}
	:global(.app-msg) {
		padding: 0.6rem 0.8rem;
		font-size: 0.9rem;
		border: 1px solid var(--color-tron-green);
		color: var(--color-tron-green);
		border-radius: 0.6rem;
	}
	:global(.app-msg.error) {
		border-color: var(--color-tron-red);
		color: var(--color-tron-red);
	}
	:global(.app-sheet-backdrop) {
		position: fixed;
		inset: 0;
		z-index: 40;
		background: rgba(0, 0, 0, 0.6);
		display: flex;
		align-items: flex-end;
		justify-content: center;
	}
	:global(.app-sheet) {
		width: 100%;
		max-width: 40rem;
		max-height: 90dvh;
		overflow-y: auto;
		padding: 1rem 1rem calc(env(safe-area-inset-bottom) + 1rem);
		background: var(--color-tron-bg-secondary);
		border-top: 1px solid var(--color-tron-cyan);
		border-radius: 1rem 1rem 0 0;
	}
</style>
