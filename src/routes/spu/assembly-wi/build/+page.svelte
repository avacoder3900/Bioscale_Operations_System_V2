<script lang="ts">
	import { deserialize, enhance } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import { onMount, tick } from 'svelte';
	import type { SubmitFunction } from '@sveltejs/kit';
	import {
		buildProgress,
		buildStatus,
		checksLeft,
		finalSubassembly,
		sectionChecked,
		sectionsToCheck,
		answerFor,
		currentStep,
		requiredSections,
		stepNeed,
		deducts,
		firstOpenSection,
		bucketLabel,
		buildLabel,
		normalizeBucketCode,
		partsOf,
		partsProgress,
		scanKey,
		sectionConfirmed,
		serialFor,
		serialsLeft,
		serialReady,
		materialForField,
		stepTitle,
		tabLabel,
		toolsOf,
		type BuildTone
	} from '$lib/spu-build/progress';

	let { data } = $props();

	type Msg = { kind: 'ok' | 'warn'; text: string };
	type Operator = { name: string; badgeCode: string | null };

	// ── view state ────────────────────────────────────────────────────────────
	let operator = $state<Operator | null>(null);
	let nameDraft = $state('');
	let gateError = $state<string | null>(null);
	let view = $state<'board' | 'build'>('board');
	let activeId = $state<string | null>(null);
	let activeSection = $state<number>(0);
	let scan = $state('');
	let msg = $state<Msg | null>(null);
	// An unknown QR code waiting for "Add as Bucket N" (from the scan bar), and the "Add a new bucket" panel.
	let pending = $state<{ code: string; number: number } | null>(null);
	let addingBucket = $state(false);
	let newQr = $state('');
	let newQrInput = $state<HTMLInputElement | null>(null);
	let busy = $state(false);
	let scanInput = $state<HTMLInputElement | null>(null);
	let scanForm = $state<HTMLFormElement | null>(null);
	let registerForm = $state<HTMLFormElement | null>(null);
	// The current step's own scan box (only that step has one), and the section's confirm panel.
	let stepScan = $state('');
	let stepInput = $state<HTMLInputElement | null>(null);
	let confirmPanel = $state<HTMLElement | null>(null);
	let verifierInput = $state<HTMLInputElement | null>(null);
	let lightbox = $state<{ url: string; caption: string } | null>(null);
	// Scans that arrive while the last one is still saving run next, in order, instead of being dropped.
	const queued: string[] = [];
	// The operator lives in page state, so the gate must not submit before the
	// page is interactive (a fast scanner can beat hydration). With its only
	// submit button disabled, Enter in the field doesn't submit the form either.
	let ready = $state(false);
	onMount(() => (ready = true));

	// ── corrections (undo a scan, reopen a section, cancel a build) ───────────
	type CorrectionKind = 'scan' | 'section' | 'cancel' | 'answer' | 'serial';
	const REASONS: Record<CorrectionKind, string[]> = {
		scan: ['Wrong bag scanned', 'Scanned for the wrong SPU', 'Part not used', 'Other'],
		section: ['Confirmed by mistake', 'Work has to be redone', 'Other'],
		answer: ['Answered by mistake', 'Other'],
		serial: ['Typed wrong', 'Part replaced', 'Other'],
		cancel: ['Started by mistake', 'Wrong bucket', 'Build abandoned', 'Other']
	};
	let correcting = $state<{ kind: CorrectionKind; id: string } | null>(null);
	let reasonPick = $state('');
	let reasonNote = $state('');
	let cancelParts = $state<'return' | 'keep'>('return');
	const reasonOk = $derived(Boolean(reasonPick) && (reasonPick !== 'Other' || Boolean(reasonNote.trim())));
	function startCorrection(kind: CorrectionKind, id: string) {
		correcting = { kind, id };
		reasonPick = '';
		reasonNote = '';
		cancelParts = 'return';
	}
	const isCorrecting = (kind: CorrectionKind, id: string) => correcting?.kind === kind && correcting.id === id;

	const sections = $derived<any[]>(data.wi?.sections ?? []);
	const wiLike = $derived({ sections });
	const totalSteps = $derived(sections.reduce((n, s) => n + s.steps.length, 0));
	const active = $derived<any | null>(view === 'build' ? (data.builds.find((b: any) => b._id === activeId) ?? null) : null);
	const visibleSections = $derived<any[]>(active ? requiredSections(wiLike, active) : sections);
	const section = $derived<any | null>(visibleSections.find((s) => s.number === activeSection) ?? visibleSections[0] ?? null);
	const canAct = $derived(Boolean(data.canBuild && operator && active?.status === 'in_progress'));
	// Corrections also work on a completed build (it reopens); a cancelled one only allows returning parts.
	const canCorrect = $derived(Boolean(data.canBuild && operator && active && active.status !== 'cancelled'));
	const deductedOnActive = $derived((active?.scans ?? []).filter((s: any) => s.status === 'recorded' && s.deducted).length);
	const openBuilds = $derived(data.builds.filter((b: any) => b.status === 'in_progress' || b._id === activeId));

	// stepId|materialId → live (not undone) scan, and stepId → completion, for the active build
	const scanFor = $derived.by(() => {
		const map = new Map<string, any>();
		for (const s of active?.scans ?? []) if (s.status !== 'undone') map.set(scanKey(s.stepId, s.materialId), s);
		return map;
	});
	const doneFor = $derived.by(() => new Map<string, any>((active?.completedSteps ?? []).map((c: any) => [c.stepId, c])));
	// The step whose parts are scanned now (parts go in step by step), and whether this section is confirmed.
	const current = $derived<any | null>(active && section ? currentStep(section, active, wiLike) : null);
	const confirmed = $derived(Boolean(active && section && sectionConfirmed(section, active)));
	const sectionRec = $derived.by<any | null>(() => {
		if (!section) return null;
		const c = (active?.confirmations ?? []).find((x: any) => x.sectionNumber === section.number);
		if (c) return { operator: c.confirmedBy, verifier: c.verifiedBy, completedAt: c.at };
		return section.steps.map((st: any) => doneFor.get(st._id)).find(Boolean) ?? null;
	});
	// The final sub-assembly is confirmed only after every earlier sub-assembly is checked again.
	const finalSection = $derived<any | null>(finalSubassembly(wiLike));
	const onFinal = $derived(Boolean(active && section && finalSection && section.number === finalSection.number));
	const toCheck = $derived<any[]>(onFinal ? sectionsToCheck(wiLike) : []);
	const uncheckedLeft = $derived<any[]>(onFinal && active ? checksLeft(wiLike, active) : []);
	const checkRec = (n: number) => (active?.finalChecks ?? []).find((c: any) => c.sectionNumber === n) ?? null;
	const sectionPartsLeft = $derived(active && section ? partsProgress([section], active).total - partsProgress([section], active).scanned : 0);

	// Every recorded or undone scan across the builds on the board, newest event first.
	const eventAt = (s: any) => new Date(s.undoneAt ?? s.scannedAt).getTime();
	const deductions = $derived.by(() =>
		data.builds
			.flatMap((b: any) => (b.scans ?? []).filter((s: any) => s.status === 'recorded' || s.status === 'undone').map((s: any) => ({ ...s, build: b })))
			.sort((a: any, b: any) => eventAt(b) - eventAt(a))
			.slice(0, 15)
	);

	// ── helpers ───────────────────────────────────────────────────────────────
	function fmt(d: string | null | undefined) {
		return d ? new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
	}
	function sectionName(n: number | null | undefined) {
		const s = sections.find((x) => x.number === n);
		return s ? tabLabel(s) : `Section ${n}`;
	}
	function onHand(m: any): number | null {
		return m.partDefinitionId && m.partDefinitionId in data.stock ? data.stock[m.partDefinitionId] : null;
	}
	// Tools, aids and supplies for a step, one bullet each: "Torx T10 Screwdriver (TOOL-SPU-048)", "… × 2".
	function toolList(step: any): { key: string; label: string }[] {
		return toolsOf(step).map((m: any) => {
			const qty = Number(m.quantity) > 1 ? ` × ${m.quantity}${m.unit && m.unit !== 'ea' ? ` ${m.unit}` : ''}` : '';
			return { key: m._id, label: `${m.name}${m.partNumber ? ` (${m.partNumber})` : ''}${qty}` };
		});
	}
	const toneClass: Record<BuildTone, string> = {
		done: 'border-green-500/40 bg-green-900/20 text-green-300',
		idle: 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)]',
		active: 'border-[var(--color-tron-cyan)]/40 bg-[var(--color-tron-cyan)]/10 text-[var(--color-tron-cyan)]',
		cancelled: 'border-red-500/30 bg-red-900/10 text-red-300'
	};
	const msgClass = (m: Msg) =>
		m.kind === 'ok' ? 'border-green-500/30 bg-green-900/20 text-green-300' : 'border-amber-500/30 bg-amber-900/20 text-amber-200';

	/**
	 * Put the cursor where the next scan goes: the current step's scan box, or the
	 * bucket scan bar when nothing in this section needs scanning. 'next' (after a
	 * part is scanned) also scrolls to that step — or, once the section's parts are
	 * all in, to its confirm button. The confirm button itself never takes focus,
	 * so a scanner's Enter can't confirm a section by accident.
	 */
	async function focusScan(mode: 'stay' | 'next' = 'stay') {
		await tick();
		if (view === 'build' && canAct) {
			// a serial number whose part is already scanned wants typing before anything else
			const serialBox = document.querySelector<HTMLInputElement>('input[data-serial-ready]');
			if (serialBox) {
				serialBox.focus({ preventScroll: true });
				if (mode === 'next') serialBox.closest('article')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
				return;
			}
			if (current && stepInput) {
				stepInput.focus({ preventScroll: true });
				if (mode === 'next') stepInput.closest('article')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
				return;
			}
			if (!current && !confirmed && verifierInput) {
				verifierInput.focus({ preventScroll: true });
				if (mode === 'next') confirmPanel?.scrollIntoView({ behavior: 'smooth', block: 'center' });
				return;
			}
		}
		scanInput?.focus({ preventScroll: view === 'build' });
		if (mode === 'next' && view === 'build' && canAct && !confirmed) confirmPanel?.scrollIntoView({ behavior: 'smooth', block: 'center' });
	}

	function openBuild(b: any, text?: string) {
		activeId = b._id;
		view = 'build';
		activeSection = firstOpenSection(wiLike, b)?.number ?? sections[0]?.number ?? 0;
		pending = null;
		msg = text ? { kind: 'ok', text } : null;
		focusScan();
	}

	function goBoard() {
		view = 'board';
		msg = null;
		focusScan();
	}

	function changeOperator() {
		operator = null;
		nameDraft = '';
		gateError = null;
		pending = null;
		addingBucket = false;
		msg = null;
	}

	async function startAddingBucket() {
		addingBucket = true;
		newQr = '';
		pending = null;
		msg = null;
		await tick();
		newQrInput?.focus();
	}

	// After Yes/No or a confirm moves the page to another tab, its message shows at the top of that tab.
	let msgTop = $state(false);
	async function moveToSection(n: number) {
		activeSection = n;
		msgTop = true;
		await tick();
		window.scrollTo({ top: 0, behavior: 'smooth' });
	}

	function applyResult(result: any) {
		msgTop = false;
		if (result.type === 'success') msg = { kind: result.data?.kind === 'warn' ? 'warn' : 'ok', text: result.data?.message ?? 'Done.' };
		else if (result.type === 'failure') msg = { kind: 'warn', text: result.data?.error ?? 'That did not work.' };
		else if (result.type === 'error') msg = { kind: 'warn', text: 'Something went wrong. Reload the page and check Inventory deductions before scanning again.' };
		if (result.type === 'success' && result.data?.completed) {
			// Build finished: the SPU now needs validating, so land on SPU Validation with it in view.
			const udi = (result.data?.udi as string | null | undefined) ?? '';
			void goto(udi ? `/validation?spu=${encodeURIComponent(udi)}` : '/validation');
		}
	}

	// ── part photos ───────────────────────────────────────────────────────────
	// A photo of the part is read for its serial number; the operator checks it and presses Record.
	// Kept off `busy` so a scan made while a photo is being read is not held up.
	let photoBusy = $state<string | null>(null);
	const photosFor = (stepId: string, field: string) =>
		(active?.partPhotos ?? []).filter((p: any) => p.stepId === stepId && p.field === field).sort((a: any, b: any) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());

	/** Phone photos are 5-12 MB; shrink to a 2400 px JPEG so the upload stays under the server's body limit. */
	async function shrinkPhoto(file: File): Promise<Blob> {
		try {
			const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
			const scale = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
			if (scale === 1 && file.size <= 3_000_000 && /^image\/(jpeg|png|webp)$/.test(file.type)) return file;
			const canvas = document.createElement('canvas');
			canvas.width = Math.round(bmp.width * scale);
			canvas.height = Math.round(bmp.height * scale);
			canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
			bmp.close();
			const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.9));
			return blob ?? file;
		} catch {
			return file; // not decodable here (e.g. HEIC on desktop): the server says so
		}
	}

	function fillSerial(key: string, value: string) {
		const box = document.querySelector<HTMLInputElement>(`[data-serial-block="${CSS.escape(key)}"] input[name="serial"]`);
		if (!box) return;
		box.value = value.slice(0, 64);
		box.focus({ preventScroll: true });
	}

	async function readPhoto(e: Event, step: any, field: string) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file || !active || !section || photoBusy) return;
		const key = `${step._id}:${field}`;
		photoBusy = key;
		msgTop = false;
		try {
			const fd = new FormData();
			fd.set('operatorName', operator?.name ?? '');
			fd.set('badge', operator?.badgeCode ?? '');
			fd.set('buildId', active._id);
			fd.set('sectionNumber', String(section.number));
			fd.set('stepId', step._id);
			fd.set('field', field);
			fd.set('photo', await shrinkPhoto(file), 'part.jpg');
			const res = await fetch('?/readPartPhoto', { method: 'POST', body: fd, headers: { 'x-sveltekit-action': 'true' } });
			const result = deserialize(await res.text());
			await invalidateAll();
			applyResult(result);
			const serial = result.type === 'success' ? (result.data?.serialNumber as string | null | undefined) : null;
			await tick();
			if (serial) fillSerial(key, serial);
		} catch {
			msg = { kind: 'warn', text: 'The photo did not upload. Check the connection and try again.' };
		} finally {
			photoBusy = null;
		}
	}

	// ── forms ─────────────────────────────────────────────────────────────────
	// The gate: a typed name stays on this page; a badge (BDG-…) is resolved by the server.
	const identifyEnhance: SubmitFunction = ({ cancel }) => {
		const value = nameDraft.trim();
		gateError = null;
		if (!value) return cancel();
		if (!/^BDG-/i.test(value)) {
			cancel();
			operator = { name: value, badgeCode: null };
			focusScan();
			return;
		}
		busy = true;
		return async ({ result }) => {
			busy = false;
			if (result.type === 'success' && result.data?.operator) {
				operator = result.data.operator as Operator;
				nameDraft = '';
				focusScan();
			} else if (result.type === 'failure') {
				gateError = (result.data?.error as string) ?? 'That badge could not be read.';
			} else {
				gateError = 'That badge could not be read. Try again or type your name.';
			}
		};
	};

	function runNextQueued() {
		const next = queued.shift();
		if (next == null) return;
		scan = next;
		tick().then(() => scanForm?.requestSubmit());
	}

	// The scan bar. A bucket whose SPU is already on this page opens straight away;
	// every other code goes to the server, which decides what it is (see
	// handleScan): a registered bucket (opens or starts its SPU), an unknown QR
	// code (offered as the next bucket number), or a bag lot label to deduct.
	const scanEnhance: SubmitFunction = ({ cancel }) => {
		const code = scan.trim();
		// Confirm a new bucket: Enter on the empty field, or the same QR code scanned again.
		if (pending && (!code || normalizeBucketCode(code) === pending.code)) {
			cancel();
			scan = '';
			registerForm?.requestSubmit();
			return;
		}
		if (!code) return cancel();
		scan = ''; // the form data is already taken; clear now so the next scan starts clean
		if (busy) {
			cancel();
			queued.push(code);
			return;
		}
		const local = normalizeBucketCode(code);
		const found = local ? data.builds.find((b: any) => b.status === 'in_progress' && b.bucketCode === local) : null;
		if (found) {
			cancel();
			openBuild(found, `${bucketLabel(found)} scanned. Now working on ${buildLabel(found)}.`);
			return;
		}
		pending = null;
		busy = true;
		return afterScan;
	};

	// After any scan: open a bucket's build, offer a new bucket, or show what the part scan did —
	// then move the cursor to where the next scan goes (the same step, the next step, or the confirm button).
	async function afterScan({ result, update }: any) {
		await update({ reset: false });
		busy = false;
		const d: any = result.type === 'success' ? result.data : null;
		if (d?.action === 'open') {
			const b = data.builds.find((x: any) => x._id === d.buildId);
			if (b) openBuild(b, d.message);
			else applyResult(result);
		} else if (d?.action === 'register-bucket') {
			pending = { code: d.bucketCode, number: d.bucketNumber };
			msg = d.message ? { kind: 'warn', text: d.message } : null;
		} else {
			applyResult(result);
		}
		await focusScan(d?.action ? 'stay' : 'next');
		runNextQueued();
	}

	// The current step's scan box: bag barcodes for that step's parts. The server
	// files each part against the current step and refuses parts from later steps.
	const stepScanEnhance: SubmitFunction = ({ cancel }) => {
		const code = stepScan.trim();
		if (!code) return cancel();
		stepScan = ''; // the form data is already taken
		if (busy) {
			cancel();
			queued.push(code);
			return;
		}
		busy = true;
		return afterScan;
	};

	// "Confirm <section> complete": on success, go to the next section still to do.
	const sectionEnhance: SubmitFunction = () => {
		busy = true;
		return async ({ result, update }) => {
			await update({ reset: false });
			busy = false;
			applyResult(result);
			if (result.type === 'success' && result.data?.completed) return; // applyResult is taking us to SPU Validation
			if (result.type === 'success' && active && result.data?.kind === 'ok') {
				// a procedure sends you back to its question; otherwise on to the next section still to do
				let target = result.data?.openSection as number | undefined;
				if (target == null) {
					const req = requiredSections(wiLike, active);
					const at = req.findIndex((s) => s.number === activeSection);
					target = [...req.slice(at + 1), ...req.slice(0, at)].find((s) => !sectionConfirmed(s, active))?.number;
				}
				if (target != null && target !== activeSection) await moveToSection(target);
			}
			focusScan();
		};
	};

	// Yes/No: Yes moves on to the next step; No opens the procedure the question sends you to.
	const answerEnhance: SubmitFunction = () => {
		busy = true;
		return async ({ result, update }) => {
			await update({ reset: false });
			busy = false;
			applyResult(result);
			const open = result.type === 'success' ? (result.data?.openSection as number | undefined) : undefined;
			if (open != null) {
				await moveToSection(open);
				focusScan();
			} else {
				focusScan('next');
			}
		};
	};

	// Adding a bucket: from the scan bar (start=1, opens the new SPU) or the "Add a new bucket" panel (register only).
	const registerEnhance: SubmitFunction = () => {
		busy = true;
		return async ({ result, update }) => {
			await update({ reset: false });
			busy = false;
			applyResult(result);
			if (result.type === 'success') {
				pending = null;
				addingBucket = false;
				newQr = '';
				const id = result.data?.buildId as string | undefined;
				const b = id ? data.builds.find((x: any) => x._id === id) : null;
				if (b) openBuild(b, result.data?.message as string);
			}
			focusScan();
		};
	};

	const actionEnhance: SubmitFunction = () => {
		busy = true;
		return async ({ result, update }) => {
			await update({ reset: false });
			busy = false;
			applyResult(result);
			focusScan('next');
		};
	};

	// Corrections close their panel on success; on failure it stays open with the message above.
	const correctionEnhance: SubmitFunction = () => {
		busy = true;
		return async ({ result, update }) => {
			await update({ reset: false });
			busy = false;
			applyResult(result);
			if (result.type === 'success') correcting = null;
			focusScan('next');
		};
	};
</script>

{#snippet who()}
	<input type="hidden" name="operatorName" value={operator?.name ?? ''} />
	<input type="hidden" name="badge" value={operator?.badgeCode ?? ''} />
{/snippet}

{#snippet reasonFields(kind: CorrectionKind)}
	<label class="flex flex-col gap-1 text-xs font-semibold text-[var(--color-tron-text-secondary)]">
		Why
		<select name="reason" bind:value={reasonPick} required class="min-h-11 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-3 text-sm font-normal text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none">
			<option value="" disabled>Choose a reason</option>
			{#each REASONS[kind] as r (r)}<option value={r}>{r}</option>{/each}
		</select>
	</label>
	<label class="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs font-semibold text-[var(--color-tron-text-secondary)]">
		Note {reasonPick === 'Other' ? '(required)' : '(optional)'}
		<input name="note" bind:value={reasonNote} maxlength="160" autocomplete="off" class="min-h-11 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-3 text-sm font-normal text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none" />
	</label>
{/snippet}

{#snippet keepButton(label: string)}
	<button type="button" onclick={() => { correcting = null; focusScan(); }} class="min-h-11 rounded border border-[var(--color-tron-border)] px-4 text-sm text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]">{label}</button>
{/snippet}

<div class="space-y-5">
	<!-- ═══ Header ═══ -->
	<div class="flex flex-wrap items-center justify-between gap-4">
		<div>
			<p class="text-xs text-[var(--color-tron-text-secondary)]">
				<a href="/spu" class="hover:text-[var(--color-tron-cyan)] hover:underline">SPU</a>
				/ <a href="/spu/assembly-wi" class="hover:text-[var(--color-tron-cyan)] hover:underline">SPU Assembly WI</a>
				{#if data.wi}· <span class="font-mono">{data.wi.documentNumber} · v{data.wi.currentVersion}</span>{/if}
			</p>
			<h1 class="text-2xl font-bold text-[var(--color-tron-cyan)]">Build SPUs</h1>
		</div>
		{#if operator}
			<div class="flex items-center gap-3">
				<span class="text-sm text-[var(--color-tron-text-secondary)]">Operator</span>
				<span class="font-semibold text-[var(--color-tron-text)]">{operator.name}</span>
				<button type="button" onclick={changeOperator} class="min-h-11 rounded border border-[var(--color-tron-border)] px-3 text-sm text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]">Change operator</button>
			</div>
		{/if}
	</div>

	{#if !data.wi}
		<div class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-6 text-sm text-[var(--color-tron-text-secondary)]">
			No work instruction has been imported yet. <a href="/spu/assembly-wi" class="text-[var(--color-tron-cyan)] underline">Import the SPU Assembly WI</a> before building.
		</div>
	{:else}
		{#if !data.canBuild}
			<p class="rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-4 py-2 text-sm text-[var(--color-tron-text-secondary)]">
				You can follow builds here. Starting builds and scanning parts needs SPU write access.
			</p>
		{/if}

		<!-- ═══ Gate: who is building? ═══ -->
		{#if data.canBuild && !operator}
			<section class="mx-auto mt-10 max-w-md rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] p-8">
				<h2 class="text-2xl font-semibold text-[var(--color-tron-text)]">Who is building?</h2>
				<p class="mt-2 mb-6 text-sm text-[var(--color-tron-text-secondary)]">
					Enter your name or scan your badge before you start. It is recorded on every build you start, every step you complete and every part you scan.
				</p>
				<form method="POST" action="?/identify" use:enhance={identifyEnhance} class="flex flex-col gap-3">
					<label for="opname" class="text-sm font-semibold text-[var(--color-tron-text)]">Your name or badge</label>
					<input
						id="opname"
						name="badge"
						type="text"
						autocomplete="off"
						bind:value={nameDraft}
						class="min-h-12 w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-4 text-lg text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none"
					/>
					{#if gateError}<p role="alert" class="text-sm text-amber-300">{gateError}</p>{/if}
					<button type="submit" disabled={!ready || !nameDraft.trim() || busy} class="min-h-12 rounded bg-[var(--color-tron-cyan)] font-semibold text-black hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">
						{busy ? 'Checking badge…' : 'Start building'}
					</button>
				</form>
			</section>
		{/if}

		<!-- ═══ Scan bar ═══ -->
		{#if data.canBuild && operator}
			<section class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-5 py-4">
				<form method="POST" action="?/scan" use:enhance={scanEnhance} bind:this={scanForm} class="flex flex-wrap items-end gap-3">
					{@render who()}
					<input type="hidden" name="buildId" value={active?.status === 'in_progress' ? active._id : ''} />
					<input type="hidden" name="sectionNumber" value={section?.number ?? ''} />
					<div class="flex min-w-[18rem] flex-1 flex-col gap-1.5">
						<label for="scan" class="text-sm font-semibold text-[var(--color-tron-text)]">Scan the Bucket Barcode</label>
						<input
							id="scan"
							name="code"
							type="text"
							autocomplete="off"
							placeholder="Scan the QR code on the bucket"
							bind:value={scan}
							bind:this={scanInput}
							class="min-h-12 w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-4 font-mono text-lg text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none"
						/>
					</div>
					<!-- Never disabled: a disabled submit button also blocks Enter in the field, which drops scans. -->
					<button type="submit" class="min-h-12 rounded bg-[var(--color-tron-cyan)] px-5 font-semibold text-black hover:opacity-90">{busy ? 'Recording…' : 'Enter'}</button>
				</form>
				{#if msg && !(view === 'build' && canAct)}
					<p role="status" class="mt-3 rounded border px-4 py-2.5 text-sm font-medium {msgClass(msg)}">{msg.text}</p>
				{/if}
				{#if pending}
					<form method="POST" action="?/registerBucket" use:enhance={registerEnhance} bind:this={registerForm} class="mt-3 flex flex-wrap items-center justify-between gap-3 rounded border border-[var(--color-tron-cyan)]/40 bg-[var(--color-tron-cyan)]/10 px-4 py-3">
						{@render who()}
						<input type="hidden" name="qrCode" value={pending.code} />
						<input type="hidden" name="start" value="1" />
						<span class="font-medium text-[var(--color-tron-text)]">
							This QR code isn't a bucket yet. Add it as <strong>Bucket {pending.number}</strong> and start <strong>{data.nextUdi || `SPU ${data.nextBuildNumber}`}</strong> in it, with {operator.name} as the builder?
							<span class="block font-mono text-xs font-normal text-[var(--color-tron-text-secondary)]">{pending.code}</span>
							<span class="block text-sm font-normal text-[var(--color-tron-text-secondary)]">Scan it again or press Enter to add it.</span>
						</span>
						<div class="flex gap-2">
							<button type="submit" disabled={busy} class="min-h-11 rounded bg-[var(--color-tron-cyan)] px-4 font-semibold text-black hover:opacity-90 disabled:opacity-50">Add as Bucket {pending.number}</button>
							<button type="button" onclick={() => { pending = null; focusScan(); }} class="min-h-11 rounded border border-[var(--color-tron-border)] px-4 text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]">Cancel</button>
						</div>
					</form>
				{/if}
			</section>
		{/if}

		<!-- ═══ Board ═══ -->
		{#if (!data.canBuild || operator) && view === 'board'}
			<section>
				<!-- Buckets: every registered QR code and what is in it -->
				<div class="mb-5 flex flex-wrap items-center gap-2">
					<span class="text-xs font-semibold text-[var(--color-tron-text-secondary)]">Buckets</span>
					{#each data.buckets as k (k._id)}
						{@const holder = data.builds.find((b: any) => b.status === 'in_progress' && b.bucketCode === k.qrCode)}
						<span title={k.qrCode} class="rounded border px-3 py-1.5 text-sm {holder ? 'border-[var(--color-tron-cyan)]/40 text-[var(--color-tron-text)]' : 'border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)]'}">
							<span class="font-semibold text-[var(--color-tron-text)]">Bucket {k.number}</span> · {holder ? `${buildLabel(holder)} in progress` : 'empty'}
						</span>
					{:else}
						<span class="text-sm text-[var(--color-tron-text-secondary)]">None yet.</span>
					{/each}
					{#if data.canBuild && operator && !addingBucket}
						<button type="button" onclick={startAddingBucket} class="min-h-11 rounded border border-dashed border-[var(--color-tron-cyan)]/60 px-3.5 text-sm font-semibold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10">+ Add a new bucket</button>
					{/if}
				</div>
				{#if data.canBuild && operator && addingBucket}
					<form method="POST" action="?/registerBucket" use:enhance={registerEnhance} class="mb-5 flex flex-wrap items-end gap-3 rounded-lg border border-[var(--color-tron-cyan)]/40 bg-[var(--color-tron-cyan)]/10 px-5 py-4">
						{@render who()}
						<input type="hidden" name="start" value="0" />
						<div class="flex min-w-[18rem] flex-1 flex-col gap-1.5">
							<label for="newqr" class="text-sm font-semibold text-[var(--color-tron-text)]">Scan the new bucket's QR code. It becomes Bucket {data.nextBucketNumber}.</label>
							<input id="newqr" name="qrCode" type="text" autocomplete="off" bind:value={newQr} bind:this={newQrInput} class="min-h-12 w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-4 font-mono text-lg text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none" />
						</div>
						<button type="submit" disabled={busy || !newQr.trim()} class="min-h-12 rounded bg-[var(--color-tron-cyan)] px-5 font-semibold text-black hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">Add as Bucket {data.nextBucketNumber}</button>
						<button type="button" onclick={() => { addingBucket = false; focusScan(); }} class="min-h-12 rounded border border-[var(--color-tron-border)] px-4 text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]">Cancel</button>
					</form>
				{/if}

				<div class="mb-4 flex flex-wrap items-end justify-between gap-3">
					<div>
						<h2 class="text-xl font-semibold text-[var(--color-tron-text)]">Builds In Progress</h2>
						<p class="mt-1 text-sm text-[var(--color-tron-text-secondary)]">One bucket per SPU. Scanning an empty bucket, or Start New Build, allocates the next UDI and adds the SPU to SPU Inventory.</p>
					</div>
					{#if data.canBuild && operator}
						{@const freeBuckets = data.buckets.filter((k: any) => !data.builds.some((b: any) => b.status === 'in_progress' && b.bucketCode === k.qrCode))}
						<form method="POST" action="?/startBuild" use:enhance={registerEnhance} class="flex flex-wrap items-end gap-2 rounded-lg border border-[var(--color-tron-cyan)]/40 bg-[var(--color-tron-cyan)]/10 px-4 py-3">
							{@render who()}
							<div class="flex flex-col gap-1">
								<span class="text-xs font-semibold text-[var(--color-tron-text-secondary)]">Next UDI</span>
								<span class="font-mono text-lg font-semibold text-[var(--color-tron-cyan)]">{data.nextUdi || '—'}</span>
							</div>
							<label class="flex flex-col gap-1 text-xs font-semibold text-[var(--color-tron-text-secondary)]">Bucket
								<select name="bucketId" required class="min-h-11 rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-3 text-sm text-[var(--color-tron-text)]">
									{#each freeBuckets as k (k._id)}<option value={k._id}>Bucket {k.number}</option>{/each}
								</select>
							</label>
							<button type="submit" disabled={busy || !freeBuckets.length} title={freeBuckets.length ? '' : 'Every bucket holds a build. Add a new bucket first.'} class="min-h-11 rounded bg-[var(--color-tron-cyan)] px-4 font-semibold text-black hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">Start New Build</button>
						</form>
					{/if}
				</div>
				{#if !data.builds.length}
					<div class="rounded-lg border border-dashed border-[var(--color-tron-border)] p-6 text-sm text-[var(--color-tron-text-secondary)]">
						No builds yet. Scan a bucket's QR code or use Start New Build to start {data.nextUdi || `SPU ${data.nextBuildNumber}`}.
					</div>
				{:else}
					<div class="overflow-x-auto rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)]">
						<table class="w-full min-w-[56rem] text-left text-sm">
							<thead class="bg-[var(--color-tron-bg)] text-xs text-[var(--color-tron-text-secondary)]">
								<tr>
									<th scope="col" class="px-4 py-2.5 font-semibold">Bucket</th>
									<th scope="col" class="px-4 py-2.5 font-semibold">SPU</th>
									<th scope="col" class="px-4 py-2.5 font-semibold">Status</th>
									<th scope="col" class="px-4 py-2.5 font-semibold">Progress</th>
									<th scope="col" class="px-4 py-2.5 font-semibold">Started by</th>
									<th scope="col" class="px-4 py-2.5 font-semibold">Started</th>
									<th scope="col" class="px-4 py-2.5 font-semibold">Last activity</th>
									<th scope="col" class="px-4 py-2.5"><span class="sr-only">Open</span></th>
								</tr>
							</thead>
							<tbody>
								{#each data.builds as b (b._id)}
									{@const status = buildStatus(wiLike, b)}
									{@const p = buildProgress(wiLike, b)}
									{@const pp = partsProgress(requiredSections(wiLike, b), b)}
									<tr class="border-t border-[var(--color-tron-border)]">
										<td class="whitespace-nowrap px-4 py-3.5 font-semibold text-[var(--color-tron-text)]">{bucketLabel(b)}</td>
										<td class="whitespace-nowrap px-4 py-3.5 font-semibold text-[var(--color-tron-text)]">
											{buildLabel(b)}
											{#if !b.udi && b.status !== 'cancelled' && data.canBuild && operator}
												<form method="POST" action="?/assignUdi" use:enhance={registerEnhance} class="mt-1">
													{@render who()}
													<input type="hidden" name="buildId" value={b._id} />
													<button type="submit" disabled={busy} title="Allocates {data.nextUdi} to this build and adds it to SPU Inventory" class="rounded border border-[var(--color-tron-cyan)]/50 px-2 py-0.5 text-xs font-semibold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-50">Assign UDI {data.nextUdi}</button>
												</form>
											{/if}
										</td>
										<td class="whitespace-nowrap px-4 py-3.5"><span class="inline-block rounded-full border px-2.5 py-0.5 text-xs font-semibold {toneClass[status.tone]}">{status.label}</span></td>
										<td class="min-w-[11rem] px-4 py-3.5">
											<div class="h-2 overflow-hidden rounded bg-[var(--color-tron-border)]"><div class="h-2 bg-[var(--color-tron-cyan)]" style="width: {p.total ? Math.round((p.done / p.total) * 100) : 0}%"></div></div>
											<div class="mt-1 text-xs text-[var(--color-tron-text-secondary)]">{p.done} of {p.total} steps{pp.total ? ` · ${pp.scanned} of ${pp.total} parts` : ''}</div>
										</td>
										<td class="px-4 py-3.5 text-[var(--color-tron-text)]">{b.startedBy?.name}</td>
										<td class="px-4 py-3.5 text-[var(--color-tron-text-secondary)]">{fmt(b.startedAt)}</td>
										<td class="px-4 py-3.5 text-[var(--color-tron-text-secondary)]">{b.lastActivityBy ? `${b.lastActivityBy} · ${fmt(b.lastActivityAt)}` : 'No activity yet'}</td>
										<td class="px-4 py-2">
											<button type="button" onclick={() => openBuild(b)} aria-label="Open {buildLabel(b)} in {bucketLabel(b)}" class="min-h-11 rounded border border-[var(--color-tron-cyan)]/50 px-4 font-semibold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10">Open</button>
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}
			</section>
		{/if}

		<!-- ═══ One build ═══ -->
		{#if (!data.canBuild || operator) && active && section}
			{@const status = buildStatus(wiLike, active)}
			{@const p = buildProgress(wiLike, active)}
			<section class="space-y-4">
				<div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
					<div>
						<h2 class="text-2xl font-semibold text-[var(--color-tron-text)]">{buildLabel(active)} · {bucketLabel(active)}</h2>
						<p class="mt-1 text-sm text-[var(--color-tron-text-secondary)]">Started by {active.startedBy?.name} · {fmt(active.startedAt)} · {status.label} · {p.done} of {p.total} steps</p>
					</div>
					<div class="flex flex-wrap gap-2">
						{#if canAct && !isCorrecting('cancel', active._id)}
							<button type="button" onclick={() => startCorrection('cancel', active._id)} class="min-h-11 rounded border border-red-500/40 px-4 font-semibold text-red-300 hover:bg-red-900/20">Cancel build</button>
						{/if}
						<button type="button" onclick={goBoard} class="min-h-11 rounded border border-[var(--color-tron-border)] px-4 font-semibold text-[var(--color-tron-text)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]">All builds</button>
					</div>
				</div>

				{#if canAct && isCorrecting('cancel', active._id)}
					<form method="POST" action="?/cancelBuild" use:enhance={correctionEnhance} class="space-y-3 rounded-lg border border-red-500/40 bg-red-900/10 px-5 py-4">
						{@render who()}
						<input type="hidden" name="buildId" value={active._id} />
						<p class="font-semibold text-[var(--color-tron-text)]">Cancel {buildLabel(active)}? {bucketLabel(active)} is freed for a new build. The record stays, marked cancelled.</p>
						{#if deductedOnActive}
							<fieldset class="space-y-2 text-sm text-[var(--color-tron-text)]">
								<legend class="mb-1 text-xs font-semibold text-[var(--color-tron-text-secondary)]">{deductedOnActive} scanned part{deductedOnActive === 1 ? ' was' : 's were'} deducted from stock for this build</legend>
								<label class="flex min-h-11 items-center gap-3"><input type="radio" name="parts" value="return" bind:group={cancelParts} class="h-5 w-5" /> {deductedOnActive === 1 ? 'Put it back in stock (it goes back in its bag)' : 'Put them back in stock (they go back in their bags)'}</label>
								<label class="flex min-h-11 items-center gap-3"><input type="radio" name="parts" value="keep" bind:group={cancelParts} class="h-5 w-5" /> {deductedOnActive === 1 ? 'Leave it deducted (it was used or scrapped)' : 'Leave them deducted (they were used or scrapped)'}</label>
							</fieldset>
						{/if}
						<div class="flex flex-wrap items-end gap-3">
							{@render reasonFields('cancel')}
						</div>
						<div class="flex flex-wrap gap-2">
							<button type="submit" disabled={busy || !reasonOk} class="min-h-11 rounded bg-red-500 px-4 font-semibold text-black hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">Cancel {buildLabel(active)}</button>
							{@render keepButton('Keep building')}
						</div>
					</form>
				{/if}

				{#if active.status === 'cancelled'}
					<p class="rounded border border-red-500/30 bg-red-900/10 px-4 py-2.5 text-sm text-red-200">
						Cancelled by {active.cancelledBy?.name} · {fmt(active.cancelledAt)} · {active.cancelReason}.
						{#if active.partsReturnedOnCancel === true}Its scanned parts went back in stock.{:else if active.partsReturnedOnCancel === false}Its scanned parts were left deducted; undo any that go back on the shelf.{/if}
					</p>
				{/if}

				{#if active.corrections?.length}
					<details class="rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-4 py-2.5 text-sm">
						<summary class="cursor-pointer text-xs font-semibold text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]">Corrections ({active.corrections.length})</summary>
						<ul class="mt-2 space-y-1.5">
							{#each [...active.corrections].reverse() as c (c._id)}
								<li class="border-t border-[var(--color-tron-border)] pt-1.5">
									<span class="text-[var(--color-tron-text)]">{c.summary}</span>
									<span class="text-[var(--color-tron-text-secondary)]"> · {c.reason} · {c.operator?.name} · {fmt(c.at)}</span>
								</li>
							{/each}
						</ul>
					</details>
				{/if}

				{#if openBuilds.length > 1}
					<div class="flex flex-wrap items-center gap-2">
						<span class="text-xs text-[var(--color-tron-text-secondary)]">Switch bucket</span>
						{#each openBuilds as b (b._id)}
							<button
								type="button"
								onclick={() => openBuild(b)}
								aria-pressed={b._id === active._id}
								class="min-h-11 rounded border px-3.5 text-sm font-semibold {b._id === active._id ? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)]/15 text-[var(--color-tron-cyan)]' : 'border-[var(--color-tron-border)] text-[var(--color-tron-text)] hover:border-[var(--color-tron-cyan)]'}"
							>{bucketLabel(b)} · {buildLabel(b)}</button>
						{/each}
					</div>
				{/if}

				<div role="tablist" aria-label="Work instruction sections" class="flex flex-wrap gap-1.5">
					{#each visibleSections as s (s._id)}
						{@const sel = s.number === section.number}
						{@const ok = sectionConfirmed(s, active)}
						{@const pp = partsProgress([s], active)}
						<button
							type="button"
							role="tab"
							aria-selected={sel}
							onclick={() => { activeSection = s.number; msg = null; focusScan(); }}
							title="{tabLabel(s)} — {s.title}"
							class="min-h-11 rounded border px-3.5 text-sm font-semibold {sel ? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)] text-black' : ok ? 'border-green-500/50 bg-green-900/20 text-green-300' : 'border-[var(--color-tron-border)] text-[var(--color-tron-text)] hover:border-[var(--color-tron-cyan)]'}"
						>{tabLabel(s)} <span class="font-normal">{ok ? '· Done' : pp.total ? `${pp.scanned}/${pp.total}` : ''}</span></button>
					{/each}
				</div>

				<div class="flex flex-wrap items-start gap-5">
					<!-- steps: everything shown at once; parts are scanned step by step -->
					<div class="flex min-w-0 flex-[999_1_35rem] flex-col gap-3">
						<h3 class="text-lg font-semibold text-[var(--color-tron-text)]">{section.type === 'procedure' ? tabLabel(section) : `${tabLabel(section)} — ${section.title}`}</h3>
						{#if msg && msgTop}
							<p role="status" class="rounded border px-4 py-2.5 text-sm font-medium {msgClass(msg)}">{msg.text}</p>
						{/if}
						{#if !section.steps.length}
							<p class="text-sm text-[var(--color-tron-text-secondary)]">No steps in this section.</p>
						{/if}
						{#if onFinal && toCheck.length}
							<section class="rounded-lg border px-5 py-4 {uncheckedLeft.length ? 'border-amber-500/50 bg-amber-900/10' : 'border-green-500/40 bg-green-900/10'}">
								<h4 class="font-semibold text-[var(--color-tron-text)]">Sub-Assembly Checks Before {tabLabel(section)}</h4>
								<div class="mt-3 flex flex-col gap-2">
									{#each toCheck as s (s.number)}
										{@const checked = sectionChecked(s, active)}
										{@const rec = checked ? checkRec(s.number) : null}
										<div class="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-tron-border)] pt-2">
											<span class="text-sm font-semibold text-[var(--color-tron-text)]">{tabLabel(s)} <span class="font-normal text-[var(--color-tron-text-secondary)]">{s.title}</span></span>
											{#if checked}
												<span class="text-sm font-semibold text-green-300">Checked By {rec?.checkedBy?.name} · {fmt(rec?.at)}</span>
											{:else if !sectionConfirmed(s, active)}
												<span class="rounded-full border px-2.5 py-0.5 text-xs font-semibold {toneClass.idle}">Not Confirmed</span>
											{:else if canAct}
												<form method="POST" action="?/checkSection" use:enhance={actionEnhance}>
													{@render who()}
													<input type="hidden" name="buildId" value={active._id} />
													<input type="hidden" name="sectionNumber" value={s.number} />
													<button type="submit" disabled={busy} class="min-h-11 rounded bg-amber-400 px-4 font-semibold text-black hover:opacity-90 disabled:opacity-50">Mark {tabLabel(s)} Checked</button>
												</form>
											{:else}
												<span class="rounded-full border px-2.5 py-0.5 text-xs font-semibold {toneClass.idle}">Not Checked</span>
											{/if}
										</div>
									{/each}
								</div>
							</section>
						{/if}
						{#each section.steps as step (step._id)}
							{@const parts = partsOf(step)}
							{@const left = parts.filter((m) => !scanFor.has(scanKey(step._id, m._id))).length}
							{@const isCurrent = canAct && current?._id === step._id}
							{@const need = isCurrent ? stepNeed(step, active, wiLike) : null}
							{@const finishedRec = doneFor.get(step._id)}
							{@const tools = toolList(step)}
							<article class="rounded-lg border bg-[var(--color-tron-surface)] px-5 py-4 {isCurrent ? 'border-[var(--color-tron-cyan)] ring-1 ring-[var(--color-tron-cyan)]/40' : 'border-[var(--color-tron-border)]'}">
								<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2">
									<h4 class="flex-[1_1_20rem] font-semibold text-[var(--color-tron-text)]">Step {step.stepNumber}. {stepTitle(step)}</h4>
									<div class="flex items-center gap-2">
										{#if step.requiresEsd}<span class="rounded-full border border-red-500/40 bg-red-900/20 px-2.5 py-0.5 text-xs font-semibold text-red-300">ESD</span>{/if}
										{#each step.dhrFields ?? [] as f}<span class="rounded-full border border-[var(--color-tron-border)] px-2.5 py-0.5 text-xs font-semibold {serialFor(active, step._id, f) ? 'text-green-300' : 'text-[var(--color-tron-text-secondary)]'}">DHR: {f} S/N</span>{/each}
										{#if finishedRec}<span class="text-xs text-[var(--color-tron-text-secondary)]">Finished by {finishedRec.operator?.name} · {fmt(finishedRec.completedAt)}</span>{/if}
										<span class="rounded-full border px-2.5 py-0.5 text-xs font-semibold {confirmed || finishedRec || (parts.length && !left) ? toneClass.done : isCurrent ? toneClass.active : toneClass.idle}">
											{finishedRec ? (confirmed ? 'Done' : 'Finished') : need?.kind === 'finish' ? 'Scan Badge To Finish' : !left && serialsLeft(step, active).length ? (isCurrent ? 'Enter Serial Number' : `${serialsLeft(step, active).length} serial number${serialsLeft(step, active).length === 1 ? '' : 's'} to enter`) : step.branch && !left ? (answerFor(active, step._id) ? `Answered ${answerFor(active, step._id) === 'yes' ? 'Yes' : 'No'}` : isCurrent ? 'Answer Now' : 'Question') : !parts.length ? 'No parts to scan' : !left ? 'Parts scanned' : isCurrent ? `Scan now · ${left} of ${parts.length} left` : `${left} part${left === 1 ? '' : 's'} to scan`}
										</span>
									</div>
								</div>

								{#if step.instructionsHtml || step.images?.length}
									<div class="mt-3 grid gap-3 lg:grid-cols-5">
										<div class="wi-prose text-sm text-[var(--color-tron-text)] {step.images?.length ? 'lg:col-span-3' : 'lg:col-span-5'}">{@html step.instructionsHtml || ''}</div>
										{#if step.images?.length}
											<div class="grid grid-cols-2 gap-2 lg:col-span-2">
												{#each step.images as im, i (im._id)}
													<figure>
														<button type="button" onclick={() => (lightbox = { url: im.url, caption: im.caption || im.alt || `Step ${step.stepNumber} photo ${i + 1}` })} class="block w-full overflow-hidden rounded border border-[var(--color-tron-border)] bg-black/30 hover:border-[var(--color-tron-cyan)]/60">
															<img src={im.url} alt={im.alt || im.caption || `Step ${step.stepNumber} photo ${i + 1}`} loading="lazy" class="h-32 w-full object-contain" />
														</button>
														{#if im.caption}<figcaption class="mt-1 text-sm font-bold text-[var(--color-tron-text)]">{im.caption}</figcaption>{/if}
													</figure>
												{/each}
											</div>
										{/if}
									</div>
								{/if}
								{#if tools.length}
									<div class="mt-3">
										<div class="text-xs font-semibold uppercase tracking-wide text-pink-300">Tools And Supplies</div>
										<ul class="mt-1 list-disc space-y-0.5 pl-5 text-sm text-pink-300">
											{#each tools as t (t.key)}<li>{t.label}</li>{/each}
										</ul>
									</div>
								{/if}

								{#if parts.length}
									<div class="mt-3 flex flex-col gap-2">
										{#each parts as m (m._id)}
											{@const rec = scanFor.get(scanKey(step._id, m._id))}
											{@const stock = onHand(m)}
											{@const qty = Number(m.quantity) > 0 ? Number(m.quantity) : 1}
											{@const short = !rec && deducts(m) && stock != null && stock < qty}
											{@const note = [short ? 'Not enough on hand for this step.' : '', m.notes ?? ''].filter(Boolean).join(' ')}
											{@const ps = m.partDefinitionId ? data.partScan?.[m.partDefinitionId] : null}
											{@const nothingToScan = !m.partDefinitionId || Boolean(ps && !ps.lot && !ps.barcode)}
											<div class="flex flex-wrap items-center gap-x-4 gap-y-2 rounded border px-3 py-2.5 {rec ? 'border-green-500/30 bg-green-900/10' : 'border-[var(--color-tron-border)] bg-[var(--color-tron-bg)]'}">
												<div class="min-w-0 flex-[1_1_16rem]">
													<div class="font-semibold text-[var(--color-tron-text)]"><span class="font-mono text-[var(--color-tron-cyan)]">{m.partNumber ?? '—'}</span> · {m.name}</div>
													<div class="text-xs text-[var(--color-tron-text-secondary)]">
														Needs {qty} {m.unit || 'ea'} ·
														{#if !m.partDefinitionId}not linked to the inventory catalog{:else if m.deductFromInventory === false}not deducted from inventory{:else}{stock ?? 0} on hand{/if}
													</div>
													{#if note}<div class="text-xs font-medium text-amber-300">{note}</div>{/if}
												</div>
												{#if rec}
													{@const canUndo = rec.status === 'recorded' && data.canBuild && operator && (active.status !== 'cancelled' || rec.deducted)}
													<div class="flex flex-wrap items-center gap-3">
														<div class="text-sm font-semibold text-green-300">
															{#if rec.status === 'pending'}Recording…{:else if rec.status === 'undoing'}Undoing…{:else if rec.deducted}{rec.lotLabel ? `Scanned · ${rec.lotLabel}` : rec.source === 'manual' ? 'Recorded Without Scan' : 'Scanned · Part Barcode'} · {rec.previousQuantity} → {rec.newQuantity} · {rec.operator?.name}{:else}{rec.lotLabel ? `Scanned · ${rec.lotLabel}` : 'Recorded'} · not deducted · {rec.operator?.name}{/if}
														</div>
														{#if canUndo && !isCorrecting('scan', rec._id)}
															<button type="button" onclick={() => startCorrection('scan', rec._id)} aria-label="Undo the scan of {m.partNumber ?? ''} {m.name}" class="min-h-11 rounded border border-[var(--color-tron-border)] px-3 text-sm text-[var(--color-tron-text-secondary)] hover:border-amber-500/60 hover:text-amber-300">Undo</button>
														{/if}
													</div>
													{#if canUndo && isCorrecting('scan', rec._id)}
														<form method="POST" action="?/undoScan" use:enhance={correctionEnhance} class="basis-full space-y-3 rounded border border-amber-500/40 bg-amber-900/10 px-4 py-3">
															{@render who()}
															<input type="hidden" name="buildId" value={active._id} />
															<input type="hidden" name="scanId" value={rec._id} />
															<p class="text-sm text-[var(--color-tron-text)]">
																Undo this scan of <span class="font-mono">{m.partNumber ?? m.name}</span>?
																{rec.deducted ? `${rec.quantity} ${rec.unit} goes back in stock.` : 'Nothing was deducted, so stock is unchanged.'}
																{#if active.status !== 'cancelled'}It has to be scanned again before step {step.stepNumber} is finished.{/if}
																{#if confirmed}{tabLabel(section)} will need confirming again.{/if}
																{#if active.status === 'completed'}{buildLabel(active)} goes back to in progress.{/if}
															</p>
															<div class="flex flex-wrap items-end gap-3">{@render reasonFields('scan')}</div>
															<div class="flex flex-wrap gap-2">
																<button type="submit" disabled={busy || !reasonOk} class="min-h-11 rounded bg-amber-400 px-4 font-semibold text-black hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">Undo scan</button>
																{@render keepButton('Keep it')}
															</div>
														</form>
													{/if}
												{:else if isCurrent}
													{#if !nothingToScan}
														<div class="text-xs text-[var(--color-tron-text-secondary)]">{ps && !ps.lot ? 'Scan its part barcode below' : 'Scan its bag below'}</div>
													{/if}
													<form method="POST" action="?/recordPart" use:enhance={actionEnhance}>
														{@render who()}
														<input type="hidden" name="buildId" value={active._id} />
														<input type="hidden" name="sectionNumber" value={section.number} />
														<input type="hidden" name="stepId" value={step._id} />
														<input type="hidden" name="materialId" value={m._id} />
														<button type="submit" disabled={busy} aria-label="Record {m.partNumber ?? ''} {m.name} without a scan" class="min-h-11 rounded border border-[var(--color-tron-cyan)]/50 px-3.5 text-sm font-semibold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 disabled:opacity-50">Record Without Scan</button>
													</form>
												{/if}
											</div>
										{/each}
									</div>
								{/if}

								{#if isCurrent && (left || need?.kind === 'finish')}
									<!-- the one place to scan right now: this step's part bags, then the badge that finishes it -->
									<form method="POST" action="?/scan" use:enhance={stepScanEnhance} class="mt-3 rounded border border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/5 px-4 py-3">
										{@render who()}
										<input type="hidden" name="buildId" value={active._id} />
										<input type="hidden" name="sectionNumber" value={section.number} />
										<div class="flex flex-wrap items-end gap-3">
											<div class="flex min-w-[16rem] flex-1 flex-col gap-1.5">
												<label for="stepscan" class="text-sm font-semibold text-[var(--color-tron-text)]">{need?.kind === 'finish' ? `Scan your badge to finish step ${step.stepNumber}` : `Scan the barcode on each part's bag for step ${step.stepNumber}`}</label>
												<input
													id="stepscan"
													name="code"
													type="text"
													autocomplete="off"
													placeholder={need?.kind === 'finish' ? 'Badge' : `${left} part${left === 1 ? '' : 's'} left in this step`}
													bind:value={stepScan}
													bind:this={stepInput}
													class="min-h-12 w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-4 font-mono text-lg text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none"
												/>
											</div>
											<!-- Never disabled: a disabled submit button also blocks Enter in the field, which drops scans. -->
											<button type="submit" class="min-h-12 rounded bg-[var(--color-tron-cyan)] px-5 font-semibold text-black hover:opacity-90">{busy ? 'Recording…' : 'Enter'}</button>
										</div>
										{#if msg && !msgTop}
											<p role="status" class="mt-3 rounded border px-4 py-2.5 text-sm font-medium {msgClass(msg)}">{msg.text}</p>
										{/if}
									</form>
								{/if}

								{#if (step.dhrFields ?? []).length}
									{@const pendingFields = serialsLeft(step, active)}
									<div class="mt-3 rounded border px-4 py-3 {isCurrent && pendingFields.some((f: string) => serialReady(step, active, f)) ? 'border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/5' : 'border-[var(--color-tron-border)] bg-[var(--color-tron-bg)]'}">
										<p class="font-semibold text-[var(--color-tron-text)]">Serial Numbers For The DHR</p>
										{#each step.dhrFields ?? [] as f (f)}
											{@const rec = (active.serials ?? []).find((x: any) => x.stepId === step._id && x.field === f)}
											{#if rec}
												<div class="mt-2 flex flex-wrap items-center gap-3 text-sm">
													<span class="text-[var(--color-tron-text)]">{f}:</span>
													<span class="font-mono font-semibold text-green-300">{rec.serial}</span>
													<span class="text-[var(--color-tron-text-secondary)]">{rec.operator?.name} · {fmt(rec.recordedAt)}</span>
													{#if canCorrect && !isCorrecting('serial', `${step._id}:${f}`)}
														<button type="button" onclick={() => startCorrection('serial', `${step._id}:${f}`)} class="rounded border border-[var(--color-tron-border)] px-3 py-1 text-xs font-semibold text-[var(--color-tron-text-secondary)] hover:text-[var(--color-tron-text)]">Change</button>
													{/if}
												</div>
												{#if canCorrect && isCorrecting('serial', `${step._id}:${f}`)}
													<form method="POST" action="?/changeSerial" use:enhance={correctionEnhance} class="mt-2 space-y-3 rounded border border-amber-500/40 bg-amber-900/10 px-4 py-3">
														{@render who()}
														<input type="hidden" name="buildId" value={active._id} />
														<input type="hidden" name="stepId" value={step._id} />
														<input type="hidden" name="field" value={f} />
														<p class="text-sm text-[var(--color-tron-text)]">Clear the {f} serial number {rec.serial} and enter it again?{#if confirmed} {tabLabel(section)} will need confirming again.{/if}</p>
														<div class="flex flex-wrap items-end gap-3">{@render reasonFields('serial')}</div>
														<div class="flex flex-wrap gap-2"><button type="submit" disabled={busy || !reasonOk} class="min-h-11 rounded bg-amber-400 px-4 font-semibold text-black hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">Clear Serial Number</button>{@render keepButton('Keep It')}</div>
													</form>
												{/if}
											{:else if isCurrent && serialReady(step, active, f)}
												<form method="POST" action="?/recordSerial" use:enhance={actionEnhance} data-serial-block="{step._id}:{f}" class="mt-2 flex flex-wrap items-end gap-2">
													{@render who()}
													<input type="hidden" name="buildId" value={active._id} />
													<input type="hidden" name="sectionNumber" value={section.number} />
													<input type="hidden" name="stepId" value={step._id} />
													<input type="hidden" name="field" value={f} />
													<label class="flex min-w-[16rem] flex-1 flex-col gap-1 text-sm font-semibold text-[var(--color-tron-text)]">{f} Serial Number
														<input name="serial" type="text" autocomplete="off" required maxlength="64" data-serial-ready="1" class="min-h-12 w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-4 font-mono text-lg text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none" />
													</label>
													<button type="submit" disabled={busy} class="min-h-12 rounded bg-[var(--color-tron-cyan)] px-5 font-semibold text-black hover:opacity-90 disabled:opacity-50">Record</button>
													<label class="flex min-h-12 cursor-pointer items-center rounded border border-[var(--color-tron-cyan)]/60 px-5 font-semibold text-[var(--color-tron-cyan)] hover:bg-[var(--color-tron-cyan)]/10 {photoBusy ? 'pointer-events-none opacity-50' : ''}">
														{photoBusy === `${step._id}:${f}` ? 'Reading Photo' : 'Read Serial Number From Photo'}
														<input type="file" accept="image/*" class="sr-only" disabled={Boolean(photoBusy)} onchange={(e) => readPhoto(e, step, f)} />
													</label>
												</form>
											{:else}
												<p class="mt-2 text-sm text-[var(--color-tron-text-secondary)]">{f}: not entered yet{#if !serialReady(step, active, f)} · scan {materialForField(step, f)?.name ?? 'its part'} first{/if}</p>
											{/if}
											{#each photosFor(step._id, f) as p, i (p._id)}
												<div class="mt-2 flex flex-wrap items-start gap-3 rounded border border-[var(--color-tron-border)] px-3 py-2 text-sm">
													<button type="button" onclick={() => (lightbox = { url: p.url, caption: `${f} · ${p.operator?.name ?? ''} · ${fmt(p.uploadedAt)}` })} class="shrink-0"><img src={p.url} alt="{f} Photo" loading="lazy" class="h-16 w-16 rounded object-cover" /></button>
													<div class="min-w-0 flex-1">
														<p class="font-semibold text-[var(--color-tron-text)]">Numbers Read From Photo <span class="font-normal text-[var(--color-tron-text-secondary)]">{p.operator?.name} · {fmt(p.uploadedAt)}</span></p>
														{#if p.status === 'failed'}
															<p class="text-amber-200">{p.readError ?? 'Not read.'}</p>
														{:else if !p.serialNumber && !(p.numbers ?? []).length}
															<p class="text-amber-200">Nothing readable on this photo.</p>
														{:else}
															<div class="mt-1 flex flex-wrap gap-2">
																{#each [...(p.serialNumber ? [{ label: `Serial Number${p.serialConfidence && p.serialConfidence !== 'high' ? ` (${p.serialConfidence} confidence)` : ''}`, value: p.serialNumber }] : []), ...(p.numbers ?? [])] as n}
																	{#if i === 0 && !rec && isCurrent && serialReady(step, active, f)}
																		<button type="button" onclick={() => fillSerial(`${step._id}:${f}`, n.value)} class="rounded border border-[var(--color-tron-border)] px-2.5 py-1 text-left hover:border-[var(--color-tron-cyan)]"><span class="text-[var(--color-tron-text-secondary)]">{n.label}:</span> <span class="font-mono font-semibold text-[var(--color-tron-text)]">{n.value}</span></button>
																	{:else}
																		<span class="rounded border border-[var(--color-tron-border)] px-2.5 py-1"><span class="text-[var(--color-tron-text-secondary)]">{n.label}:</span> <span class="font-mono font-semibold text-[var(--color-tron-text)]">{n.value}</span></span>
																	{/if}
																{/each}
															</div>
														{/if}
														{#if p.notes}<p class="mt-1 text-amber-200">{p.notes}</p>{/if}
													</div>
												</div>
											{/each}
										{/each}
									</div>
								{/if}
								{#if step.branch}
									<!-- Yes/No question: Yes = step done; No = do its procedure first -->
									{@const ans = answerFor(active, step._id)}
									{@const rec = (active.answers ?? []).find((a: any) => a.stepId === step._id)}
									{@const proc = sections.find((x) => x._id === step.branch.noSectionId)}
									<div class="mt-3 rounded border px-4 py-3 {isCurrent ? 'border-[var(--color-tron-cyan)]/50 bg-[var(--color-tron-cyan)]/5' : 'border-[var(--color-tron-border)] bg-[var(--color-tron-bg)]'}">
										<p class="font-semibold text-[var(--color-tron-text)]">{step.branch.question}</p>
										{#if !ans}
											{#if isCurrent && !left}
												<form method="POST" action="?/answer" use:enhance={answerEnhance} class="mt-3 flex flex-wrap gap-3">
													{@render who()}
													<input type="hidden" name="buildId" value={active._id} />
													<input type="hidden" name="sectionNumber" value={section.number} />
													<input type="hidden" name="stepId" value={step._id} />
													<button type="submit" name="answer" value="yes" disabled={busy} class="min-h-12 min-w-[7rem] rounded bg-green-500 px-6 text-lg font-semibold text-black hover:opacity-90 disabled:opacity-50">Yes</button>
													<button type="submit" name="answer" value="no" disabled={busy} class="min-h-12 min-w-[7rem] rounded bg-amber-400 px-6 text-lg font-semibold text-black hover:opacity-90 disabled:opacity-50">No</button>
												</form>
											{/if}
										{:else}
											<div class="mt-2 flex flex-wrap items-center gap-3 text-sm">
												<span class="font-semibold {ans === 'yes' ? 'text-green-300' : 'text-amber-300'}">Answered {ans === 'yes' ? 'Yes' : 'No'}</span>
												{#if rec}<span class="text-[var(--color-tron-text-secondary)]">{rec.operator?.name} · {fmt(rec.answeredAt)}</span>{/if}
												{#if ans === 'no' && proc}
													<button type="button" onclick={() => { activeSection = proc.number; msg = null; window.scrollTo({ top: 0, behavior: 'smooth' }); focusScan(); }} class="min-h-11 rounded border border-amber-500/50 px-3.5 font-semibold text-amber-300 hover:bg-amber-900/20">
														{sectionConfirmed(proc, active) ? `${tabLabel(proc)} · Done` : `Open ${tabLabel(proc)}`}
													</button>
												{/if}
												{#if canCorrect && !isCorrecting('answer', step._id)}
													<button type="button" onclick={() => startCorrection('answer', step._id)} class="min-h-11 rounded border border-[var(--color-tron-border)] px-3 text-[var(--color-tron-text-secondary)] hover:border-amber-500/60 hover:text-amber-300">Change Answer</button>
												{/if}
											</div>
											{#if canCorrect && isCorrecting('answer', step._id)}
												<form method="POST" action="?/changeAnswer" use:enhance={correctionEnhance} class="mt-3 space-y-3 rounded border border-amber-500/40 bg-amber-900/10 px-4 py-3">
													{@render who()}
													<input type="hidden" name="buildId" value={active._id} />
													<input type="hidden" name="stepId" value={step._id} />
													<p class="text-sm text-[var(--color-tron-text)]">Clear the {ans === 'yes' ? 'Yes' : 'No'} answer and ask again?{#if confirmed} {tabLabel(section)} will need confirming again.{/if}</p>
													<div class="flex flex-wrap items-end gap-3">{@render reasonFields('answer')}</div>
													<div class="flex flex-wrap gap-2">
														<button type="submit" disabled={busy || !reasonOk} class="min-h-11 rounded bg-amber-400 px-4 font-semibold text-black hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">Clear Answer</button>
														{@render keepButton('Keep It')}
													</div>
												</form>
											{/if}
										{/if}
										{#if isCurrent && !left && msg && !msgTop}
											<p role="status" class="mt-3 rounded border px-4 py-2.5 text-sm font-medium {msgClass(msg)}">{msg.text}</p>
										{/if}
									</div>
								{/if}
							</article>
						{/each}

						<!-- one confirmation for the whole section, after its last step -->
						{#if section.steps.length}
							<section bind:this={confirmPanel} class="rounded-lg border px-5 py-4 {confirmed ? 'border-green-500/40 bg-green-900/10' : 'border-[var(--color-tron-border)] bg-[var(--color-tron-surface)]'}">
								{#if confirmed}
									<div class="flex flex-wrap items-center justify-between gap-3">
										<p class="font-semibold text-green-300">{tabLabel(section)} confirmed complete{sectionRec ? ` by ${sectionRec.operator?.name}${sectionRec.verifier ? `, verified by ${sectionRec.verifier?.name}` : ''} · ${fmt(sectionRec.completedAt)}` : ''}.</p>
										{#if canCorrect && !isCorrecting('section', section._id)}
											<button type="button" onclick={() => startCorrection('section', section._id)} class="min-h-11 rounded border border-[var(--color-tron-border)] px-3 text-sm text-[var(--color-tron-text-secondary)] hover:border-amber-500/60 hover:text-amber-300">Reopen {tabLabel(section)}</button>
										{/if}
									</div>
									{#if canCorrect && isCorrecting('section', section._id)}
										<form method="POST" action="?/reopenSection" use:enhance={correctionEnhance} class="mt-3 space-y-3 rounded border border-amber-500/40 bg-amber-900/10 px-4 py-3">
											{@render who()}
											<input type="hidden" name="buildId" value={active._id} />
											<input type="hidden" name="sectionNumber" value={section.number} />
											<p class="text-sm text-[var(--color-tron-text)]">
												Reopen {tabLabel(section)} on {buildLabel(active)}? Its scanned parts stay; it just needs confirming again.
												{#if active.status === 'completed'}{buildLabel(active)} goes back to in progress.{/if}
											</p>
											<div class="flex flex-wrap items-end gap-3">{@render reasonFields('section')}</div>
											<div class="flex flex-wrap gap-2">
												<button type="submit" disabled={busy || !reasonOk} class="min-h-11 rounded bg-amber-400 px-4 font-semibold text-black hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">Reopen {tabLabel(section)}</button>
												{@render keepButton('Keep it confirmed')}
											</div>
										</form>
									{/if}
								{:else if canAct}
									<form method="POST" action="?/completeSection" use:enhance={sectionEnhance} class="flex flex-wrap items-end justify-between gap-3">
										{@render who()}
										<input type="hidden" name="buildId" value={active._id} />
										<input type="hidden" name="sectionNumber" value={section.number} />
										{#if current}
											<p class="text-sm text-[var(--color-tron-text)]">
												{#if sectionPartsLeft}
													Scan every part above to finish {tabLabel(section)}: {sectionPartsLeft} left, starting with step {current.stepNumber}.
												{:else}
													Finish step {current.stepNumber} above before confirming {tabLabel(section)}.
												{/if}
											</p>
										{:else if uncheckedLeft.length}
											<p class="text-sm font-semibold text-amber-300">Check {uncheckedLeft.map((s) => tabLabel(s)).join(', ')} above before confirming {tabLabel(section)}.</p>
										{:else if section.type === 'setup'}
											<p class="text-sm text-[var(--color-tron-text)]">Confirm {tabLabel(section)} once every step above is done.</p>
											<button type="submit" disabled={busy} class="min-h-12 rounded bg-green-500 px-5 font-semibold text-black hover:opacity-90 disabled:opacity-50">Confirm {tabLabel(section)} Complete</button>
										{:else}
											<div class="flex min-w-[18rem] flex-1 flex-col gap-1.5">
												<label for="verifier" class="text-sm font-semibold text-[var(--color-tron-text)]">Every step in {tabLabel(section)} is finished. Scan a second operator's badge to confirm it.</label>
												<input id="verifier" name="verifierBadge" type="text" autocomplete="off" placeholder="Second Operator's Badge" bind:this={verifierInput} class="min-h-12 w-full rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg)] px-4 font-mono text-lg text-[var(--color-tron-text)] focus:border-[var(--color-tron-cyan)] focus:outline-none" />
											</div>
											<!-- Never disabled: a disabled submit button also blocks Enter in the field, which drops scans. -->
											<button type="submit" class="min-h-12 rounded bg-green-500 px-5 font-semibold text-black hover:opacity-90">{busy ? 'Confirming…' : `Confirm ${tabLabel(section)} Complete`}</button>
										{/if}
									</form>
									{#if msg && !current && !msgTop}
										<p role="status" class="mt-3 rounded border px-4 py-2.5 text-sm font-medium {msgClass(msg)}">{msg.text}</p>
									{/if}
								{:else}
									<p class="text-sm text-[var(--color-tron-text-secondary)]">{tabLabel(section)} is not confirmed.</p>
								{/if}
							</section>
						{/if}
					</div>

					<!-- deductions -->
					<aside class="min-w-0 flex-[1_1_20rem] rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-surface)] px-5 py-4">
						<h3 class="text-lg font-semibold text-[var(--color-tron-text)]">Inventory deductions</h3>
						<p class="mt-1 mb-3 text-xs text-[var(--color-tron-text-secondary)]">Every scan, across all buckets, newest first.</p>
						{#if !deductions.length}
							<p class="text-sm text-[var(--color-tron-text-secondary)]">No parts scanned yet.</p>
						{/if}
						<div class="flex flex-col gap-2.5">
							{#each deductions as t (t._id)}
								<div class="border-t border-[var(--color-tron-border)] pt-2.5 text-sm">
									<div class="font-semibold text-[var(--color-tron-text)]">
										<span class="font-mono text-[var(--color-tron-cyan)]">{t.partNumber ?? '—'}</span> ·
										{#if t.status === 'undone'}
											{#if t.deducted}<span class="text-green-300">+{t.quantity} {t.unit} returned</span> ({t.returnedQuantity != null ? `${t.returnedQuantity - t.quantity} → ${t.returnedQuantity}` : 'undone'}){:else}<span class="text-[var(--color-tron-text-secondary)]">undone</span>{/if}
										{:else if t.deducted}<span class="text-red-300">−{t.quantity} {t.unit}</span> ({t.previousQuantity} → {t.newQuantity}){:else}<span class="text-[var(--color-tron-text-secondary)]">not deducted</span>{/if}
									</div>
									<div class="text-xs text-[var(--color-tron-text)]">{t.name}{t.lotLabel ? ` · ${t.lotLabel}` : ''}</div>
									<div class="text-xs text-[var(--color-tron-text-secondary)]">{buildLabel(t.build)} · {bucketLabel(t.build)} · {sectionName(t.sectionNumber)} step {t.stepNumber}</div>
									{#if t.status === 'undone'}
										<div class="text-xs text-amber-300">Undone by {t.undoneBy?.name} · {fmt(t.undoneAt)} · {t.undoReason}</div>
										<div class="text-xs text-[var(--color-tron-text-secondary)]">Scanned by {t.operator?.name} · {fmt(t.scannedAt)}</div>
									{:else}
										<div class="text-xs text-[var(--color-tron-text-secondary)]">{t.operator?.name} · {fmt(t.scannedAt)}</div>
									{/if}
								</div>
							{/each}
						</div>
					</aside>
				</div>
			</section>
		{/if}
	{/if}
</div>

{#if lightbox}
	<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4" role="dialog" aria-modal="true" tabindex="-1" onclick={() => (lightbox = null)} onkeydown={(e) => { if (e.key === 'Escape') lightbox = null; }}>
		<figure class="max-h-full max-w-5xl">
			<img src={lightbox.url} alt={lightbox.caption} class="max-h-[85vh] w-auto rounded object-contain" />
			<figcaption class="mt-2 text-center text-base font-bold text-white">{lightbox.caption} <span class="ml-2 text-sm font-normal text-white/60">(click to close)</span></figcaption>
		</figure>
	</div>
{/if}

<style>
	.wi-prose :global(p) { margin: 0 0 0.5rem; }
	.wi-prose :global(p:last-child) { margin-bottom: 0; }
	.wi-prose :global(ul), .wi-prose :global(ol) { margin: 0.25rem 0 0.5rem 1.25rem; }
	.wi-prose :global(ul) { list-style: disc; }
	.wi-prose :global(ol) { list-style: decimal; }
	.wi-prose :global(strong) { color: var(--color-tron-text); font-weight: 600; }
	.wi-prose :global(table) { border-collapse: collapse; width: 100%; font-size: 0.8rem; }
	.wi-prose :global(td), .wi-prose :global(th) { border: 1px solid var(--color-tron-border); padding: 0.25rem 0.5rem; text-align: left; vertical-align: top; }
	.wi-prose :global(img) { max-width: 100%; height: auto; }
</style>
