/**
 * Svelte action: every link inside the node opens in a new tab, including links in
 * {@html} content that changes later. Work instruction HTML can't carry target
 * (the sanitizer drops it), and a link that replaced the page mid-build would lose
 * the operator's place.
 */
export function newTabLinks(node: HTMLElement) {
	const apply = () => {
		for (const a of node.querySelectorAll<HTMLAnchorElement>('a[href]')) {
			a.target = '_blank';
			a.rel = 'noopener noreferrer';
		}
	};
	apply();
	const observer = new MutationObserver(apply);
	observer.observe(node, { childList: true, subtree: true });
	return { destroy: () => observer.disconnect() };
}
