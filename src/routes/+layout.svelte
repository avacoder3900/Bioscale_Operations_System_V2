<script lang="ts">
	import './layout.css';
	import favicon from '$lib/assets/favicon.svg';
	import { untrack } from 'svelte';
	import type { Snippet } from 'svelte';
	import { page, navigating } from '$app/stores';
	import { enhance } from '$app/forms';
	import GridBackground from '$lib/components/ui/GridBackground.svelte';
	import AskBimsWidget from '$lib/components/ask-bims/AskBimsWidget.svelte';
	import { pageTitle } from '$lib/page-titles';

	interface Props {
		children: Snippet;
		data: {
			canAccessDocuments: boolean;
			canAccessInventory: boolean;
			canAccessCartridges: boolean;
			canAccessAssays: boolean;
			canAccessDevices: boolean;
			canAccessTestResults: boolean;
			canAccessAdmin: boolean;
			isBoxConnected: boolean;
			particleStatus: 'connected' | 'stale' | 'disconnected';
		};
	}

	let { children, data }: Props = $props();
	let loggingOut = $state(false);
	let menuOpen = $state(false);

	// Tablets at Post-Mortem Inspect are single-purpose stations — drop the BIMS
	// header and the Ask BIMS widget on touch devices there. Mouse-driven
	// desktops keep both.
	const hideChromeOnTouch = $derived(
		$page.url.pathname.startsWith('/manufacturing/cart-mfg/post-mortem-inspect')
	);

	// The phone app (hub PRD 15) has its own frame under /app: no BIMS header, no page padding, no Ask BIMS.
	const isPhoneApp = $derived($page.url.pathname === '/app' || $page.url.pathname.startsWith('/app/'));

	// Navigation timeout — if client-side routing is stuck for >10s, force a full page load
	$effect(() => {
		const nav = $navigating;
		if (nav) {
			const targetUrl = nav.to?.url.href ?? window.location.href;
			const timer = setTimeout(() => {
				window.location.href = targetUrl;
			}, 10000);
			return () => clearTimeout(timer);
		}
	});

	// sectionPaths: sibling route trees that belong to this nav item's section but
	// keep their own URLs (e.g. SPU Mfg owns Assembly / Work Instructions / Validation).
	// exact: opt out of prefix matching, so an item like /spu does not stay lit
	// on subroutes that belong to other nav items (/spu/mfg/*, /spu/cleaning).
	type NavItem = { href: string; label: string; icon: string; sectionPaths?: string[]; exact?: boolean };
	type NavGroup = { label: string; icon: string; items: NavItem[] };

	const topItems: NavItem[] = [
		{
			href: '/',
			label: 'Dashboard',
			icon: 'M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6'
		},
		{
			// PRD 05 D12/R13: "Kanban" became "List" (same icon); the board is retired.
			href: '/list',
			label: 'List',
			sectionPaths: ['/kanban'],
			icon: 'M9 17V7m0 10a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2h2a2 2 0 012 2m0 10a2 2 0 002 2h2a2 2 0 002-2M9 7a2 2 0 012-2h2a2 2 0 012 2m0 10V7'
		}
	];

	const navGroups: NavGroup[] = [
		{
			label: 'SPU',
			icon: 'M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z',
			items: [
				{
					href: '/spu',
					label: 'SPU Inventory',
					exact: true,
					icon: 'M4 6h16M4 10h16M4 14h16M4 18h16'
				},
				{ href: '/spu/assembly-wi', label: 'SPU Assembly WI', sectionPaths: ['/spu/mfg/barcodes'], icon: 'M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z' },
				{ href: '/spu/heat-shield', label: 'Cut Heat Shields', icon: 'M4 6h16v4H4V6zm0 8h16v4H4v-4z' },
				{
					href: '/spu/mfg/servicing',
					label: 'SPU Servicing',
					icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z'
				},
				{
					href: '/validation',
					label: 'SPU Validation',
					icon: 'M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z'
				}
			]
		},
		{
			label: 'Manufacturing',
			icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35',
			items: [
				{ href: '/manufacturing/cart-mfg', label: 'Cart Mfg', icon: 'M4 5a1 1 0 011-1h14a1 1 0 011 1v2a1 1 0 01-1 1H5a1 1 0 01-1-1V5zM4 13a1 1 0 011-1h6a1 1 0 011 1v6a1 1 0 01-1 1H5a1 1 0 01-1-1v-6zM16 13a1 1 0 011-1h2a1 1 0 011 1v6a1 1 0 01-1 1h-2a1 1 0 01-1-1v-6z' },
				{ href: '/manufacturing/reagent-lots', label: 'Reagent Lots', icon: 'M9 2v6M15 2v6M9 8h6M7 8h10a2 2 0 012 2v9a3 3 0 01-3 3H8a3 3 0 01-3-3v-9a2 2 0 012-2z' },
				{ href: '/manufacturing/print-barcodes', label: 'Print Barcodes', icon: 'M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z' },
				{ href: '/manufacturing/print-barcodes/zebra', label: 'Print Barcodes (Zebra)', icon: 'M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z' },
				{ href: '/cv', label: 'Computer Vision', icon: 'M15 12a3 3 0 11-6 0 3 3 0 016 0z M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z' },
				{ href: '/shipping', label: 'Shipping', icon: 'M13 16V6a1 1 0 00-1-1H4a1 1 0 00-1 1v10a1 1 0 001 1h1m8-1a1 1 0 01-1 1H9m4-1V8a1 1 0 011-1h2.586a1 1 0 01.707.293l3.414 3.414a1 1 0 01.293.707V16a1 1 0 01-1 1h-1m-6-1a1 1 0 001 1h1M5 17a2 2 0 104 0m-4 0a2 2 0 114 0m6 0a2 2 0 104 0m-4 0a2 2 0 114 0' },
				{ href: '/opentrons-clone', label: 'Opentron Clone', icon: 'M9 3h6m-3 0v4m-5 2h10a2 2 0 012 2v9a2 2 0 01-2 2H7a2 2 0 01-2-2v-9a2 2 0 012-2zm2 4h6m-6 4h6m-6 4h3' }
			]
		},
		{
			label: 'Inventory & Supply',
			icon: 'M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4',
			items: [
				{ href: '/parts', label: 'Parts', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01' },
				{ href: '/parts/accession', label: 'ROG', icon: 'M8 4H6a2 2 0 00-2 2v12a2 2 0 002 2h12a2 2 0 002-2V6a2 2 0 00-2-2h-2m-4-1v8m0 0l3-3m-3 3L9 8' },
				{ href: '/inventory/fridge-storage', label: 'Fridge Storage', icon: 'M6 2h12a1 1 0 011 1v18a1 1 0 01-1 1H6a1 1 0 01-1-1V3a1 1 0 011-1zm0 12h12M10 6h1' },
				{ href: '/inventory/transactions', label: 'Transactions', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4' }
			]
		},
		{
			label: 'Cartridges',
			icon: 'M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z',
			items: [
				{ href: '/cartridge-dashboard', label: 'Cart Dashboard', icon: 'M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z' },
				{ href: '/cartridge-admin', label: 'Cart Admin', icon: 'M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4' },
				{ href: '/assays', label: 'Assays', icon: 'M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z' }
			]
		},
		{
			label: 'Infrastructure',
			icon: 'M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z',
			items: [
				{ href: '/equipment/activity', label: 'Equipment', icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35' },
				{ href: '/spu/cleaning', label: 'Cleaning', icon: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z' },
				{ href: '/devices', label: 'Devices', icon: 'M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z' },
				{ href: '/test-results', label: 'Test Results', icon: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z' }
			]
		},
		{
			label: 'Admin',
			icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35',
			items: [
				{ href: '/documents', label: 'Documents', icon: 'M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z' },
				{ href: '/customers', label: 'Customers', icon: 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z' },
				{ href: '/app-accounts', label: 'App Accounts', icon: 'M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z' },
				{ href: '/admin', label: 'User Manager', icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35' }
			]
		}
	];

	const filteredGroups = $derived.by(() => {
		return navGroups.map(group => {
			const filtered = group.items.filter(item => {
				if (item.href === '/inventory/transactions') return data.canAccessInventory;
				if (item.href === '/cartridges') return data.canAccessCartridges;
				if (item.href === '/assays') return data.canAccessAssays;
				if (item.href === '/devices') return data.canAccessDevices;
				if (item.href === '/test-results') return data.canAccessTestResults;
				if (item.href === '/documents') return data.canAccessDocuments;
				if (item.href === '/admin') return data.canAccessAdmin;
				return true;
			});
			return { ...group, items: filtered };
		}).filter(group => group.items.length > 0);
	});

	let expandedGroups = $state(new Set<string>());

	// Auto-expand the group that owns the current page. `untrack` matters:
	// without it the effect depends on expandedGroups itself, so every caret
	// click re-ran it and instantly re-expanded the active group — collapsing
	// the group you were "in" looked broken / cross-wired with other groups.
	$effect(() => {
		const current = $page.url.pathname;
		const groups = filteredGroups;
		untrack(() => {
			let changed = false;
			for (const group of groups) {
				if (!expandedGroups.has(group.label) && group.items.some((item) => matchesItem(item, current))) {
					expandedGroups.add(group.label);
					changed = true;
				}
			}
			if (changed) expandedGroups = new Set(expandedGroups);
		});
	});

	function toggleGroup(label: string) {
		if (expandedGroups.has(label)) {
			expandedGroups.delete(label);
		} else {
			expandedGroups.add(label);
		}
		expandedGroups = new Set(expandedGroups);
	}

	const allNavItems = $derived([
		...topItems,
		...filteredGroups.flatMap(g => g.items)
	]);

	const activeLabel = $derived.by(() => {
		const current = $page.url.pathname;
		for (const item of allNavItems) {
			if (matchesItem(item, current)) return item.label;
		}
		return 'Navigate';
	});

	function matchesItem(item: NavItem, currentPath: string): boolean {
		if (item.href === '/') return currentPath === '/';
		if (item.exact) return currentPath === item.href;
		const paths = [item.href, ...(item.sectionPaths ?? [])];
		return paths.some((p) => currentPath === p || currentPath.startsWith(p + '/'));
	}

	function isActive(href: string, currentPath: string): boolean {
		const item = allNavItems.find((i) => i.href === href);
		if (item) return matchesItem(item, currentPath);
		if (href === '/') return currentPath === '/';
		return currentPath.startsWith(href);
	}

	function closeMenu() {
		menuOpen = false;
	}

	// Every tab title comes from src/lib/page-titles.ts; pages don't set their own <title>.
	let tabTitle = $derived($page.error ? 'Error' : pageTitle($page.route.id, $page.data, $page.params));
</script>

<svelte:head><title>{tabTitle}</title><link rel="icon" href={favicon} /></svelte:head>
<GridBackground>
	<div class="min-h-screen">
		<!-- Header — hidden on /cv routes (CV has its own layout header) -->
		<header class="border-b border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] {hideChromeOnTouch ? '[@media(pointer:coarse)]:hidden' : ''}" class:hidden={$page.url.pathname.startsWith('/cv') || isPhoneApp}>
			<div class="mx-auto px-4 sm:px-6 lg:px-8">
				<div class="flex h-14 items-center justify-between">
					<a href="/" class="flex shrink-0 items-center gap-2">
						<div
							class="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--color-tron-cyan)]"
						>
							<svg
								class="h-5 w-5 text-[var(--color-tron-bg-primary)]"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
							>
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									stroke-width="2"
									d="M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z"
								/>
							</svg>
						</div>
						<div>
							<h1 class="tron-text-primary tron-heading text-xl font-bold">Bioscale Internal Management System</h1>
						</div>
					</a>

					<div class="flex items-center gap-2">
						<!-- Navigation Dropdown -->
						<div class="relative">
							<button
								type="button"
								class="flex min-h-[var(--size-touch-target)] items-center gap-2 rounded-lg px-4 py-2 font-medium transition-all duration-200
									text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-bg-tertiary)]"
								onclick={() => (menuOpen = !menuOpen)}
							>
								<svg class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
									<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16" />
								</svg>
								<span>{activeLabel}</span>
								<svg class="h-4 w-4 transition-transform {menuOpen ? 'rotate-180' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor">
									<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
								</svg>
							</button>

							{#if menuOpen}
								<!-- Backdrop -->
								<!-- svelte-ignore a11y_no_static_element_interactions -->
								<!-- svelte-ignore a11y_click_events_have_key_events -->
								<div class="fixed inset-0 z-40" onclick={closeMenu}></div>

								<!-- Dropdown -->
								<div
									class="absolute right-0 z-50 mt-2 w-64 overflow-hidden rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] shadow-lg shadow-black/50 max-h-[80vh] overflow-y-auto"
								>
									{#each topItems as item (item.href)}
										{@const active = isActive(item.href, $page.url.pathname)}
										<a
											href={item.href}
											class="flex min-h-[var(--size-touch-target)] items-center gap-3 px-4 py-2 transition-all duration-150
												{active
												? 'bg-[var(--color-tron-cyan)] text-[var(--color-tron-bg-primary)]'
												: 'text-[var(--color-tron-text-secondary)] hover:bg-[var(--color-tron-bg-tertiary)] hover:text-[var(--color-tron-cyan)]'}"
											onclick={closeMenu}
										>
											<svg class="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
												<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d={item.icon} />
											</svg>
											<span class="font-medium">{item.label}</span>
										</a>
									{/each}

									{#each filteredGroups as group (group.label)}
										<div class="border-t border-[var(--color-tron-border)]">
											<!-- svelte-ignore a11y_no_static_element_interactions -->
											<!-- svelte-ignore a11y_click_events_have_key_events -->
											<div
												class="flex min-h-[var(--size-touch-target)] cursor-pointer items-center gap-3 px-4 py-2 text-[var(--color-tron-text-secondary)] hover:bg-[var(--color-tron-bg-tertiary)] hover:text-[var(--color-tron-cyan)] select-none"
												onclick={() => toggleGroup(group.label)}
											>
												<svg class="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
													<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d={group.icon} />
												</svg>
												<span class="flex-1 font-semibold text-sm uppercase tracking-wider">{group.label}</span>
												<svg class="h-4 w-4 transition-transform {expandedGroups.has(group.label) ? 'rotate-180' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor">
													<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
												</svg>
											</div>

											{#if expandedGroups.has(group.label)}
												{#each group.items as item (item.href)}
													{@const active = isActive(item.href, $page.url.pathname)}
													<a
														href={item.href}
														class="flex min-h-[var(--size-touch-target)] items-center gap-3 pl-8 pr-4 py-2 transition-all duration-150
															{active
															? 'bg-[var(--color-tron-cyan)] text-[var(--color-tron-bg-primary)]'
															: 'text-[var(--color-tron-text-secondary)] hover:bg-[var(--color-tron-bg-tertiary)] hover:text-[var(--color-tron-cyan)]'}"
														onclick={closeMenu}
													>
														<svg class="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
															<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d={item.icon} />
														</svg>
														<span class="text-sm">{item.label}</span>
													</a>
												{/each}
											{/if}
										</div>
									{/each}
								</div>
							{/if}
						</div>

						<!-- Particle Status -->
						<a
							href="/particle/settings"
							class="flex min-h-[var(--size-touch-target)] items-center gap-2 rounded-lg px-3 py-2 text-[var(--color-tron-text-secondary)] transition-all duration-200 hover:bg-[var(--color-tron-bg-tertiary)]"
							title={data.particleStatus === 'connected'
								? 'Particle: Connected'
								: data.particleStatus === 'stale'
									? 'Particle: Sync Stale'
									: 'Particle: Not Connected'}
						>
							<svg class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									stroke-width="2"
									d="M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z"
								/>
							</svg>
							<div
								class="h-2 w-2 rounded-full {data.particleStatus === 'connected'
									? 'bg-[var(--color-tron-green)]'
									: data.particleStatus === 'stale'
										? 'bg-[var(--color-tron-yellow)]'
										: 'bg-[var(--color-tron-text-secondary)]'}"
							></div>
						</a>

						<!-- Box.com Status -->
						<a
							href="/bom/settings"
							class="flex items-center gap-1.5 rounded px-2 py-1.5 text-[var(--color-tron-text-secondary)] transition-colors hover:bg-[var(--color-tron-bg-tertiary)]"
							title={data.isBoxConnected ? 'Box.com: Connected' : 'Box.com: Not Connected'}
						>
							<svg class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									stroke-width="2"
									d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4"
								/>
							</svg>
							<div
								class="h-1.5 w-1.5 rounded-full {data.isBoxConnected
									? 'bg-[var(--color-tron-green)]'
									: 'bg-[var(--color-tron-text-secondary)]'}"
							></div>
						</a>

						<a href="/account" class="text-xs text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]" title="Password, Passkeys, Sessions">Account</a>

						<!-- Logout -->
						<form
							method="POST"
							action="/logout"
							use:enhance={() => {
								loggingOut = true;
								return async ({ update }) => {
									await update();
									loggingOut = false;
								};
							}}
						>
							<button
								type="submit"
								disabled={loggingOut}
								class="rounded px-2 py-1.5 text-xs font-medium text-[var(--color-tron-text-secondary)] transition-colors
									hover:bg-[var(--color-tron-bg-tertiary)] hover:text-[var(--color-tron-red)]
									disabled:opacity-50"
							>
								{loggingOut ? '...' : 'Logout'}
							</button>
						</form>
					</div>
				</div>
			</div>
		</header>

		<!-- Main Content -->
		<main class={isPhoneApp ? '' : 'px-4 py-4 sm:px-6'}>
			{#if (data as any).user && ((data as any).user.mustChangePassword || !(data as any).user.passwordChangedAt)}
				<!-- PRD 02 R7: no recorded password change yet -->
				<a href="/account#password" class="mb-3 block rounded border border-[var(--color-tron-red)] px-3 py-2 text-sm text-[var(--color-tron-red)]">
					⚠ Choose a password of at least 12 characters
				</a>
			{/if}
			{@render children()}
		</main>
	</div>
</GridBackground>

{#if !isPhoneApp}
	<div class={hideChromeOnTouch ? '[@media(pointer:coarse)]:hidden' : ''}>
		<AskBimsWidget />
	</div>
{/if}
