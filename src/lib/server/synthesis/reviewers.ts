/**
 * Who reviews the morning draft (hub PRD 30 Amendment 1, R14, R17).
 *
 * `hub_settings.reviewers` is a list of usernames; with none stored it is
 * ['jacob']. `isReviewer` is the one test for: the Morning tab and page, the
 * phone app's Review screen, the morning API routes, who gets the morning
 * review item, whose `review` voice notes count, and who is told a review is
 * ready. Being an admin or a list manager does not make a person a reviewer.
 */
import { connectDB, AuditLog, generateId, HubSetting, User } from '$lib/server/db';

export const DEFAULT_REVIEWERS = ['jacob'];
export const REVIEWERS_MAX = 10;

const clean = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** Pure: the reviewers a settings document names; missing or not a list reads as the default. An empty list means nobody. */
export function reviewersOf(doc: unknown): string[] {
	const raw = (doc as { reviewers?: unknown } | null)?.reviewers;
	if (!Array.isArray(raw)) return [...DEFAULT_REVIEWERS];
	return [...new Set(raw.map(clean).filter(Boolean))].slice(0, REVIEWERS_MAX);
}

/** Pure: whether a user is one of the reviewers. An inactive account never is. */
export function isReviewerOf(user: { username?: string | null; isActive?: boolean } | null | undefined, reviewers: readonly string[]): boolean {
	const name = clean(user?.username);
	return !!name && user?.isActive !== false && reviewers.includes(name);
}

export async function reviewers(): Promise<string[]> {
	await connectDB();
	return reviewersOf(await HubSetting.findById('hub').select('reviewers').lean());
}

/** The single test (R14). */
export async function isReviewer(user: { username?: string | null; isActive?: boolean } | null | undefined): Promise<boolean> {
	if (!user?.username) return false;
	return isReviewerOf(user, await reviewers());
}

/** The reviewers who are active users, in the order the setting names them. */
export async function reviewerPeople(): Promise<{ _id: string; username: string }[]> {
	const names = await reviewers();
	if (!names.length) return [];
	const users: any[] = await User.find({ isActive: { $ne: false } }).select('_id username').lean();
	const byName = new Map(users.map((u) => [clean(u.username), { _id: String(u._id), username: String(u.username) }]));
	return names.map((n) => byName.get(n)).filter((u): u is { _id: string; username: string } => !!u);
}

export class ReviewersError extends Error {}

/**
 * R17: an admin names the reviewers. Every name must be an active user. The
 * change is written to the audit log with the old and the new list. The caller
 * has checked that a signed-in admin is asking.
 */
export async function setReviewers(input: unknown, actor: { _id: string; username: string }): Promise<string[]> {
	if (!Array.isArray(input)) throw new ReviewersError('reviewers must be a list of usernames.');
	const names = [...new Set(input.map(clean).filter(Boolean))];
	if (names.length > REVIEWERS_MAX) throw new ReviewersError(`Name at most ${REVIEWERS_MAX} reviewers.`);
	await connectDB();
	const users: any[] = await User.find({ isActive: { $ne: false } }).select('username').lean();
	const active = new Set(users.map((u) => clean(u.username)));
	const unknown = names.find((n) => !active.has(n));
	if (unknown) throw new ReviewersError(`"${unknown}" is not an active user.`);
	const before = await reviewers();
	await HubSetting.updateOne({ _id: 'hub' }, { $set: { reviewers: names } }, { upsert: true });
	await AuditLog.create({
		_id: generateId(),
		tableName: 'hub_settings',
		recordId: 'hub',
		action: 'UPDATE',
		oldData: { reviewers: before },
		newData: { reviewers: names, actorId: actor._id },
		reason: 'Morning reviewers changed',
		changedBy: actor.username,
		changedAt: new Date()
	});
	return names;
}
