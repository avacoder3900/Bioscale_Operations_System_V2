/** Hub PRD 30 R19: the banner states of the Review screen. */
import { describe, expect, it } from 'vitest';
import { talkBanner } from './review-talk';

describe('talkBanner', () => {
	it('an unreviewed draft with no session shows the button', () => {
		expect(talkBanner('draft', null)).toBe('talk');
		expect(talkBanner('draft', undefined)).toBe('talk');
	});
	it('a session on its way shows "starting"; a running one shows "running"', () => {
		for (const st of ['requested', 'claimed', 'starting']) expect(talkBanner('draft', st)).toBe('starting');
		expect(talkBanner('draft', 'running')).toBe('running');
	});
	it('a session that is over brings the button back while the draft is unreviewed', () => {
		for (const st of ['ended', 'failed', 'cancelled', 'expired']) expect(talkBanner('draft', st)).toBe('talk');
	});
	it('a reviewed or skipped draft, or none, shows nothing, whatever the session does', () => {
		for (const st of [null, 'requested', 'running', 'ended']) {
			expect(talkBanner('reviewed', st)).toBe('none');
			expect(talkBanner('skipped', st)).toBe('none');
			expect(talkBanner(null, st)).toBe('none');
		}
	});
});
