<script lang="ts">
	/**
	 * Phone Scanner, computer side. While it is on, barcodes scanned in the phone
	 * app (/app/scan) by the same person are typed into the scan box that has the
	 * cursor, exactly as a scanner gun would: the text, then Enter. The page's own
	 * scan handling does the rest, so a phone scan and a gun scan cannot differ.
	 */
	import { onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';

	const KEY = 'bims.phoneScanner';
	const POLL_MS = 1000;
	const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);

	interface Props {
		/** Listening for the phone. Bind it to show or switch it from the page. */
		on?: boolean;
		/** The phone is sending paperwork to this page: called at the start and at the end. */
		onPhoto?: (phase: 'start' | 'end', result: { ok: boolean; text: string; poId?: string }) => void;
	}
	let { on = $bindable(false), onPhoto }: Props = $props();

	let last = $state('');
	let warn = $state('');
	let lastBox: HTMLInputElement | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let busy = false;

	const isScanBox = (el: Element | null): el is HTMLInputElement =>
		el instanceof HTMLInputElement && ['text', 'search', ''].includes(el.type) && !el.readOnly && !el.disabled;

	/** The box a scan goes to: the one with the cursor, or the last one that had it. */
	function targetBox(): HTMLInputElement | null {
		if (isScanBox(document.activeElement)) return document.activeElement;
		if (lastBox && lastBox.isConnected && isScanBox(lastBox)) return lastBox;
		return null;
	}

	function boxName(el: HTMLInputElement | null): string {
		if (!el) return '';
		const label = el.closest('label')?.querySelector('span')?.textContent
			|| (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent : '')
			|| el.getAttribute('aria-label') || el.placeholder || el.name || '';
		return label.trim().replace(/\s+/g, ' ').slice(0, 120);
	}

	function type(code: string): boolean {
		const el = targetBox();
		if (!el) return false;
		el.focus({ preventScroll: true });
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
		setter?.call(el, code);
		el.dispatchEvent(new Event('input', { bubbles: true }));
		const enter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
		// A box that handles Enter itself stops here; a plain form field submits its form.
		if (el.dispatchEvent(enter) && el.form) el.form.requestSubmit();
		return true;
	}

	const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

	async function poll() {
		if (!on || busy || document.visibilityState !== 'visible') return;
		busy = true;
		try {
			const q = new URLSearchParams({ tab: tabId, path: location.pathname, title: document.title, field: boxName(targetBox()) });
			const res = await fetch(`/api/phone-scan?${q}`);
			if (!res.ok) return;
			const { events } = await res.json() as { events: { kind: string; code: string; note: string }[] };
			for (const ev of events ?? []) {
				if (ev.kind === 'refresh') {
					await invalidateAll();
					continue;
				}
				if (ev.kind === 'photo') {
					let result = { ok: true, text: '' } as { ok: boolean; text: string; poId?: string };
					try {
						if (ev.code) result = JSON.parse(ev.code);
					} catch { /* a result that did not arrive whole: the page still reloads */ }
					const phase = ev.note === 'start' ? 'start' : 'end';
					if (phase === 'end') await invalidateAll();
					onPhoto?.(phase, result);
					continue;
				}
				if (type(ev.code)) {
					last = ev.code;
					warn = '';
				} else {
					warn = `⚠ Click A Scan Box First: ${ev.code}`;
				}
				await pause(250); // let the page take one scan before the next
			}
		} catch {
			// offline for a moment: the next poll tries again
		} finally {
			busy = false;
		}
	}

	function loop() {
		timer = setTimeout(async () => {
			await poll();
			if (on) loop();
		}, POLL_MS);
	}

	// The page may switch `on` too (a bound button), so the polling follows the value.
	let mounted = false;
	let running = false;
	$effect(() => {
		const next = on;
		if (!mounted || next === running) return;
		running = next;
		try {
			localStorage.setItem(KEY, next ? '1' : '0');
		} catch { /* private mode */ }
		if (timer) clearTimeout(timer);
		timer = null;
		if (next) loop();
		else void fetch(`/api/phone-scan?tab=${tabId}`, { method: 'DELETE', keepalive: true }).catch(() => {});
	});

	onMount(() => {
		const remember = (e: FocusEvent) => {
			if (isScanBox(e.target as Element)) lastBox = e.target as HTMLInputElement;
		};
		document.addEventListener('focusin', remember);
		if (isScanBox(document.activeElement)) lastBox = document.activeElement;
		mounted = true;
		try {
			if (localStorage.getItem(KEY) === '1') on = true;
		} catch { /* private mode */ }
		if (on) {
			running = true;
			loop();
		}
		return () => {
			document.removeEventListener('focusin', remember);
			if (timer) clearTimeout(timer);
			if (on) void fetch(`/api/phone-scan?tab=${tabId}`, { method: 'DELETE', keepalive: true }).catch(() => {});
		};
	});
</script>

<div class="fixed bottom-4 right-4 z-40 flex max-w-[90vw] flex-col items-end gap-1 print:hidden">
	{#if on && warn}
		<span class="rounded bg-yellow-400 px-2 py-1 text-xs font-bold text-black">{warn}</span>
	{:else if on && last}
		<span class="max-w-full truncate rounded border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] px-2 py-1 font-mono text-xs text-[var(--color-tron-text)]">{last}</span>
	{/if}
	<!-- mousedown is stopped so the click does not take the cursor out of the scan box -->
	<button
		type="button"
		class="min-h-[44px] rounded-lg border px-4 text-sm font-semibold {on
			? 'border-[var(--color-tron-cyan)] bg-[var(--color-tron-cyan)] text-black'
			: 'border-[var(--color-tron-border)] bg-[var(--color-tron-bg-secondary)] text-[var(--color-tron-text-secondary)]'}"
		aria-pressed={on}
		onmousedown={(e) => e.preventDefault()}
		onclick={() => (on = !on)}
	>
		Phone Scanner {on ? 'On' : 'Off'}
	</button>
</div>
