<script lang="ts">
	/**
	 * ARM-05 — the tag registry. One row per printed AprilTag stuck somewhere:
	 * its ID (what the camera reads), its size (what turns a detection into
	 * millimetres), whether it is on the arm or fixed, and the operator's own
	 * name and group. Tags are usually registered from the Calibrate preview;
	 * this is for adding by ID, editing and archiving.
	 */
	import { enhance } from '$app/forms';
	import { sheetSizeMm, MAX_TAG_ID } from '$lib/robot-arm/apriltags';
	import type { TagSummary } from '$lib/server/robot-arm-vision';

	interface Props {
		tags: TagSummary[];
	}

	let { tags }: Props = $props();

	let editingId = $state<string | null>(null);
	let showArchived = $state(false);
	let newTagId = $state<number | null>(null);

	// The Tag Registry is hidden by default (2026-11-04); only an explicit Show is remembered as open.
	const REGISTRYHIDDEN_KEY = 'robot-arm:tag-registry-hidden';
	let registryHidden = $state(true);
	$effect(() => {
		try {
			registryHidden = localStorage.getItem(REGISTRYHIDDEN_KEY) !== '0';
		} catch {
			/* storage unavailable — default to hidden */
		}
	});
	function setRegistryHidden(value: boolean) {
		registryHidden = value;
		try {
			localStorage.setItem(REGISTRYHIDDEN_KEY, value ? '1' : '0');
		} catch {
			/* ignore */
		}
	}

	const active = $derived(tags.filter((t) => !t.archived));
	const archived = $derived(tags.filter((t) => t.archived));
	const groups = $derived([...new Set(tags.map((t) => t.group).filter((g): g is string => !!g))].sort());
	const byRole = $derived([
		{ role: 'arm', label: 'On The Arm', list: active.filter((t) => t.role === 'arm') },
		{ role: 'fixed', label: 'Fixed', list: active.filter((t) => t.role === 'fixed') }
	]);
	const newSize = $derived(newTagId != null ? sheetSizeMm(newTagId) : null);

	const keep = () => async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
		await update();
		editingId = null;
	};

	const input = 'mt-1 w-full rounded border bg-black/40 px-2 py-1 text-[length:var(--cal-arm-tag-registry-field,14px)]';
	const inputStyle = 'border-color: var(--color-tron-border); color: var(--color-tron-text)';
</script>

<section class="rounded border p-3 sm:p-4" style="border-color: var(--color-tron-border); background: var(--color-tron-surface);">
	<div class="flex items-center justify-between gap-2">
		<h2 class="text-[length:var(--cal-arm-tag-registry-heading,14px)] font-semibold tracking-wide" style="color: var(--color-tron-text)">TAG REGISTRY</h2>
		<button
			type="button"
			onclick={() => setRegistryHidden(!registryHidden)}
			class="min-h-[36px] rounded border px-3 text-[length:var(--cal-arm-tag-registry-button,12px)]"
			style="border-color: var(--color-tron-cyan); color: var(--color-tron-cyan)"
			aria-expanded={!registryHidden}
		>
			{registryHidden ? 'Show' : 'Hide'}
		</button>
	</div>
	{#if !registryHidden}

	<datalist id="arm-tag-groups">
		{#each groups as g}<option value={g}></option>{/each}
	</datalist>

	<form method="POST" action="?/createTag" use:enhance class="mt-3 grid gap-2 sm:grid-cols-[6rem_6rem_minmax(0,1.3fr)_minmax(0,2fr)_minmax(0,1.5fr)_auto] sm:items-end">
		<label class="block text-[length:var(--cal-arm-tag-registry-text,12px)]" style="color: var(--color-tron-text-secondary)">
			Tag ID
			<input name="tagId" type="number" min="0" max={MAX_TAG_ID} required bind:value={newTagId} class={input} style={inputStyle} />
		</label>
		<label class="block text-[length:var(--cal-arm-tag-registry-text,12px)]" style="color: var(--color-tron-text-secondary)">
			Size mm
			<input name="sizeMm" type="number" step="0.1" min="1" max="500" placeholder={newSize != null ? String(newSize) : 'Size'} class={input} style={inputStyle} />
		</label>
		<label class="block text-[length:var(--cal-arm-tag-registry-text,12px)]" style="color: var(--color-tron-text-secondary)">
			On
			<select name="role" required class={input} style={inputStyle}>
				<option value="arm">The Arm</option>
				<option value="fixed">Something Fixed</option>
			</select>
		</label>
		<label class="block text-[length:var(--cal-arm-tag-registry-text,12px)]" style="color: var(--color-tron-text-secondary)">
			Name
			<input name="name" required maxlength="60" placeholder="e.g. Wrist, Deck Front-Left" class={input} style={inputStyle} />
		</label>
		<label class="block text-[length:var(--cal-arm-tag-registry-text,12px)]" style="color: var(--color-tron-text-secondary)">
			Group
			<input name="group" list="arm-tag-groups" maxlength="40" class={input} style={inputStyle} />
		</label>
		<button type="submit" class="min-h-[34px] rounded px-4 text-[length:var(--cal-arm-tag-registry-button-large,14px)] font-semibold" style="background: rgba(56,189,248,0.15); color: var(--color-tron-cyan); border: 1px solid var(--color-tron-cyan);">
			Register
		</button>
	</form>

	{#if !active.length}
		<p class="mt-3 text-[length:var(--cal-arm-tag-registry-text,12px)]" style="color: var(--color-tron-text-secondary)">No Tags Registered</p>
	{/if}

	{#each byRole as g (g.role)}
		{#if g.list.length}
			<div class="mt-3">
				<p class="mb-1 text-[length:var(--cal-arm-tag-registry-heading-small,11px)] font-semibold uppercase tracking-wide" style="color: var(--color-tron-text-secondary)">{g.label}</p>
				<ul class="space-y-1">
					{#each g.list as t (t._id)}
						<li class="rounded border px-2 py-1.5" style="border-color: var(--color-tron-border)">
							{#if editingId === t._id}
								<form method="POST" action="?/updateTag" use:enhance={keep} class="grid gap-2 sm:grid-cols-[5rem_5rem_minmax(0,1.3fr)_minmax(0,2fr)_minmax(0,1.5fr)_auto_auto] sm:items-end">
									<input type="hidden" name="id" value={t._id} />
									<!-- Not edited here, but updateTag rewrites every field. -->
									<input type="hidden" name="notes" value={t.notes ?? ''} />
									<input name="tagId" type="number" min="0" max={MAX_TAG_ID} required value={t.tagId} class={input} style={inputStyle} aria-label="Tag ID" />
									<input name="sizeMm" type="number" step="0.1" min="1" max="500" required value={t.sizeMm} class={input} style={inputStyle} aria-label="Size mm" />
									<select name="role" class={input} style={inputStyle} aria-label="On">
										<option value="arm" selected={t.role === 'arm'}>The Arm</option>
										<option value="fixed" selected={t.role === 'fixed'}>Something Fixed</option>
									</select>
									<input name="name" required maxlength="60" value={t.name} class={input} style={inputStyle} aria-label="Name" />
									<input name="group" list="arm-tag-groups" maxlength="40" value={t.group ?? ''} class={input} style={inputStyle} aria-label="Group" />
									<button type="submit" class="min-h-[30px] rounded px-3 text-[length:var(--cal-arm-tag-registry-button,12px)] font-semibold" style="color: #4ade80; border: 1px solid #4ade80;">Save</button>
									<button type="button" onclick={() => (editingId = null)} class="px-2 text-[length:var(--cal-arm-tag-registry-button,12px)]" style="color: var(--color-tron-text-secondary)">Cancel</button>
								</form>
							{:else}
								<div class="flex flex-wrap items-center gap-2 text-[length:var(--cal-arm-tag-registry-text-large,14px)]">
									<span class="font-mono" style="color: var(--color-tron-text-secondary)">#{t.tagId}</span>
									<button
										type="button"
										onclick={() => (editingId = t._id)}
										title="Rename or edit this tag"
										class="hover:underline"
										style="color: var(--color-tron-text)">{t.name}</button
									>
									<span class="text-[length:var(--cal-arm-tag-registry-text,12px)]" style="color: var(--color-tron-text-secondary)">{t.sizeMm} mm{t.group ? ` · ${t.group}` : ''}</span>
									<span class="grow"></span>
									<button type="button" onclick={() => (editingId = t._id)} class="text-[length:var(--cal-arm-tag-registry-button,12px)] underline" style="color: var(--color-tron-cyan)">Edit</button>
									<form method="POST" action="?/archiveTag" use:enhance>
										<input type="hidden" name="id" value={t._id} />
										<button type="submit" class="text-[length:var(--cal-arm-tag-registry-button,12px)] underline" style="color: var(--color-tron-text-secondary)">Archive</button>
									</form>
								</div>
							{/if}
						</li>
					{/each}
				</ul>
			</div>
		{/if}
	{/each}

	{#if archived.length}
		<button type="button" onclick={() => (showArchived = !showArchived)} class="mt-3 text-[length:var(--cal-arm-tag-registry-button,12px)] underline" style="color: var(--color-tron-text-secondary)">
			{showArchived ? 'Hide' : 'Show'} Archived ({archived.length})
		</button>
		{#if showArchived}
			<ul class="mt-1 space-y-1">
				{#each archived as t (t._id)}
					<li class="flex items-center gap-2 text-[length:var(--cal-arm-tag-registry-text,12px)]" style="color: var(--color-tron-text-secondary)">
						<span class="font-mono">#{t.tagId}</span>
						{t.name}{t.group ? ` · ${t.group}` : ''}
						<form method="POST" action="?/archiveTag" use:enhance>
							<input type="hidden" name="id" value={t._id} />
							<input type="hidden" name="restore" value="1" />
							<button type="submit" class="underline" style="color: var(--color-tron-cyan)">Restore</button>
						</form>
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
	{/if}
</section>
