/**
 * Hub PRD 30 R19: what sits at the top of the Review screen. Pure, shared by the server and the page.
 *
 *   talk      the draft is unreviewed and has no live review session: the "Talk It Through" button
 *   starting  a session was asked for and is coming up
 *   running   the session is alive: "Review Session Running" with "Open"
 *   none      the draft is reviewed (or there is none): nothing
 */
export type TalkBanner = 'talk' | 'starting' | 'running' | 'none';

export function talkBanner(draftStatus: string | null | undefined, sessionStatus: string | null | undefined): TalkBanner {
	if (draftStatus !== 'draft') return 'none';
	if (sessionStatus === 'running') return 'running';
	if (sessionStatus === 'requested' || sessionStatus === 'claimed' || sessionStatus === 'starting') return 'starting';
	return 'talk';
}
