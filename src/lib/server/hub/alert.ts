/**
 * Runner-down alert (PRD 07 R25/R26): one email per outage to the people in
 * HUB_ALERT_USERNAMES when no runner has called BIMS for more than 10 minutes during
 * lab working hours. Without email configured the alert is a log line and a banner only.
 * Called from page loads and GET /api/hub/sessions; it never throws.
 */
import { env } from '$env/dynamic/private';
import { connectDB, HubSetting, User, AuditLog, generateId } from '$lib/server/db';
import { LAB_TIMEZONE } from '$lib/server/cleaning/recurrence';
import { runnerAlertDue } from './state.js';

export type RunnerAlertResult = { due: boolean; emailed: boolean; recipients: number };

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function alertUsernames(raw: string | undefined | null): string[] {
	const list = (raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9._-]{1,64}$/.test(s));
	return list.length ? [...new Set(list)] : ['jacob', 'alejandro'];
}

export async function checkRunnerAlert(now: Date = new Date()): Promise<RunnerAlertResult> {
	const none = { due: false, emailed: false, recipients: 0 };
	try {
		await connectDB();
		const doc = (await HubSetting.findById('hub').lean()) as any;
		if (!doc || !runnerAlertDue(doc, now, LAB_TIMEZONE)) return none;

		// Claim the alert first, so two page loads at once send one email.
		const claimed = await HubSetting.findOneAndUpdate(
			{ _id: 'hub', runnerAlertSentAt: doc.runnerAlertSentAt ?? null },
			{ $set: { runnerAlertSentAt: now } },
			{ strict: false }
		).lean();
		if (!claimed) return none;

		const since = doc.runnerLastSeenAt
			? new Intl.DateTimeFormat('en-US', { timeZone: LAB_TIMEZONE, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(doc.runnerLastSeenAt))
			: 'it was set up (it has never called)';
		const subject = `Hub runner silent since ${since}`;
		const users = (await User.find({ username: { $in: alertUsernames(env.HUB_ALERT_USERNAMES) }, isActive: { $ne: false } })
			.select('username email')
			.lean()) as any[];
		const to = users.map((u) => String(u.email ?? '').trim()).filter((e) => e.includes('@'));

		let emailed = false;
		let detail = 'email not configured';
		if (!env.RESEND_API_KEY) {
			// Not configured: say so once and leave it to the banner. Nothing is sent or attempted.
		} else if (!to.length) {
			detail = 'no recipient has an email address';
		} else {
			try {
				const { sendEmail } = await import('$lib/server/email');
				const text = `No hub runner has called BIMS since ${since} (runner ${doc.runnerLastSeenId ?? 'unknown'}). New agent sessions will not start, and running ones are marked failed after 5 minutes. Check that the Mini is on and the runner is running.`;
				const res = await sendEmail({ to, subject, text, html: `<p>${escapeHtml(text)}</p>`, tag: 'hub_runner_silent' });
				emailed = res.sent;
				detail = res.sent ? 'sent' : (res.error ?? res.skipped ?? 'not sent');
			} catch (e) {
				detail = e instanceof Error ? e.message : 'send failed';
			}
		}
		console.warn(`[hub] ALERT ${subject} (${detail}; recipients: ${to.length})`);
		await AuditLog.create({
			_id: generateId(), tableName: 'hub_settings', recordId: 'hub', action: 'RUNNER_ALERT',
			newData: { subject, emailed, detail: detail.slice(0, 200), recipients: to.length }, changedBy: 'system', changedAt: now
		}).catch(() => {});
		return { due: true, emailed, recipients: to.length };
	} catch (e) {
		console.warn('[hub] runner alert check failed:', e instanceof Error ? e.message : e);
		return none;
	}
}
