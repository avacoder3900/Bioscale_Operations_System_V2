<script lang="ts">
	// Tab bar shared by every /list page. Voice, Routine and Sessions belong to other packages; this only links to them.
	import { page } from '$app/stores';

	const tabs = [
		{ href: '/list', label: 'My List' },
		{ href: '/list/holding', label: 'Holding' },
		{ href: '/list/team', label: 'Team' },
		{ href: '/list/voice', label: 'Voice' },
		{ href: '/list/routine', label: 'Routine' },
		{ href: '/list/goals', label: 'Goals' },
		{ href: '/list/sessions', label: 'Sessions' },
		{ href: '/list/plans', label: 'Plans' },
		{ href: '/list/voice/journal', label: 'Journal' },
		{ href: '/list/newsletter', label: 'Newsletter' },
		{ href: '/list/voice/checkin', label: 'EOD check-in' },
		{ href: '/list/archive', label: 'Archive' }
	];
	const path = $derived($page.url.pathname);
	const active = (href: string) => (href === '/list' ? path === '/list' : path === href || path.startsWith(`${href}/`));
</script>

<nav class="-mx-1 flex gap-1 overflow-x-auto border-b border-[var(--color-tron-border)] px-1" aria-label="List">
	{#each tabs as t (t.href)}
		<a
			href={t.href}
			aria-current={active(t.href) ? 'page' : undefined}
			class="flex min-h-11 shrink-0 items-center border-b-2 px-3 text-sm font-semibold {active(t.href)
				? 'border-[var(--color-tron-cyan)] text-[var(--color-tron-cyan)]'
				: 'border-transparent text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-cyan)]'}"
		>
			{t.label}
		</a>
	{/each}
</nav>
