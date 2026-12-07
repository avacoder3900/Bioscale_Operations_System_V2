/**
 * A card's Hide/Show: hidden by default (Alejandro, 2026-12-04: "Hide
 * everything by default"; it was shown by default from 2026-11-04). Only an
 * explicit Show or Hide is remembered in this browser under `key`. Create it
 * while a component initialises (it reads storage in an effect, after hydration).
 */
export class HideToggle {
	hidden = $state(true);

	constructor(private key: string) {
		$effect(() => {
			try {
				this.hidden = localStorage.getItem(this.key) !== '0';
			} catch {
				/* storage unavailable — stay hidden */
			}
		});
	}

	toggle() {
		this.hidden = !this.hidden;
		try {
			localStorage.setItem(this.key, this.hidden ? '1' : '0');
		} catch {
			/* ignore */
		}
	}
}
