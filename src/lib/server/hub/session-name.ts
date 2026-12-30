/**
 * Session name: `<username>-<trackingNumber|id6>-<slug of title, ≤ 30 chars>`.
 * Shown in the Claude app's session list, so it has to say whose it is and what for.
 */
export const TITLE_SLUG_MAX = 30;

export function slugify(text: string, max = TITLE_SLUG_MAX): string {
	const slug = String(text ?? '')
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return slug.slice(0, max).replace(/-+$/g, '');
}

/** First six characters of an id, safe for names (tmux, branches). */
export function id6(id: string): string {
	const clean = String(id ?? '').replace(/[^A-Za-z0-9]/g, '');
	return (clean || 'xxxxxx').slice(0, 6);
}

export function buildSessionName(input: {
	username: string;
	trackingNumber?: string | null;
	taskId: string;
	title: string;
}): string {
	const user = slugify(input.username, 24) || 'user';
	const ref = slugify(input.trackingNumber ?? '', 24) || id6(input.taskId).toLowerCase();
	const title = slugify(input.title) || 'task';
	return `${user}-${ref}-${title}`;
}
