/**
 * A card's Hide/Show. Robot Arm cards are hidden by default (Alejandro, 2026-12-04:
 * "Hide everything by default"). Validation tables and graphs (Sonic, Sonic Compare,
 * Screen) are shown by default and hide only when someone picks Hide (2026-12-16):
 * pass `{ hiddenByDefault: false }`. Only an explicit Show or Hide is remembered in
 * this browser under `key`. Create it while a component initialises (it reads
 * storage in an effect, after hydration).
 */
export class HideToggle {
	hidden: boolean;

	constructor(
		private key: string,
		opts: { hiddenByDefault?: boolean } = {}
	) {
		const byDefault = opts.hiddenByDefault ?? true;
		this.hidden = $state(byDefault);
		$effect(() => {
			try {
				const v = localStorage.getItem(this.key);
				this.hidden = v === null ? byDefault : v !== '0';
			} catch {
				/* storage unavailable — keep the default */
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
