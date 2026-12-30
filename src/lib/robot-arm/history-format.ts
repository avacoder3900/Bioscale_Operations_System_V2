/**
 * Status colour and start / end time of a row on the Robot Arm History tab and
 * in Teach › Teleop Sessions (2026-12-10: the session log moved off History).
 */

/** Tailwind text colour class for a run or session status. */
export function statusColor(status: string): string {
	if (status === 'running' || status === 'pending') return 'text-yellow-400';
	if (status === 'completed') return 'text-green-400';
	if (status === 'failed') return 'text-red-400';
	if (status === 'cancelled' || status === 'stopped') return 'text-gray-400';
	return 'text-[var(--color-tron-text-secondary)]';
}

/** "Dec 10, 3:04pm"; an em dash when there is no time. */
export function formatTime(iso: string | null | undefined): string {
	if (!iso) return '—';
	const d = new Date(iso);
	const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
	const time = d
		.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
		.replace(' ', '')
		.toLowerCase();
	return `${date}, ${time}`;
}
