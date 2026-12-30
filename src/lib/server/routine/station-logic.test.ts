import { describe, it, expect } from 'vitest';
import {
	allowedUsernamesFor,
	assignStations,
	baseScheduleId,
	cleanChecklist,
	cleanPhotoUrl,
	cleanUsernames,
	perPersonScheduleId,
	stationDescription,
	stationItemTitle,
	workingDayIndex,
	CHEMISTRY_BENCH_USERNAMES,
	type StationSlot
} from './station-logic';

const eight: StationSlot[] = Array.from({ length: 8 }, (_, i) => ({ id: `ws${i + 1}`, number: i + 1, allowedUserIds: null }));
const all = () => true;

describe('workingDayIndex', () => {
	it('goes up by one each working day and skips the weekend', () => {
		const mon = workingDayIndex('2026-12-28');
		expect(workingDayIndex('2026-12-29')).toBe(mon + 1);
		expect(workingDayIndex('2027-01-01')).toBe(mon + 4); // Friday
		expect(workingDayIndex('2027-01-04')).toBe(mon + 5); // next Monday
	});
	it('gives a weekend day the following Monday number', () => {
		expect(workingDayIndex('2027-01-02')).toBe(workingDayIndex('2027-01-04'));
		expect(workingDayIndex('2027-01-03')).toBe(workingDayIndex('2027-01-04'));
	});
	it('works before the anchor date', () => {
		expect(workingDayIndex('2025-12-31') + 1).toBe(workingDayIndex('2026-01-01'));
	});
});

describe('assignStations', () => {
	const six = ['a', 'b', 'c', 'd', 'e', 'f'];

	it('gives every person exactly one station and no station twice', () => {
		for (let day = 0; day < 40; day++) {
			const r = assignStations(eight, six, all, day);
			expect(r.map((x) => x.userId).sort()).toEqual(six);
			expect(new Set(r.map((x) => x.stationId)).size).toBe(6);
		}
	});

	it('is the same answer every time for the same day', () => {
		expect(assignStations(eight, six, all, 7)).toEqual(assignStations(eight, six, all, 7));
	});

	it('moves each person along one station per working day', () => {
		const at = (day: number) => assignStations(eight, six, all, day).find((x) => x.userId === 'a')!.stationId;
		expect([0, 1, 2, 8].map(at)).toEqual(['ws1', 'ws2', 'ws3', 'ws1']);
	});

	it('cleans every station over a run of days', () => {
		const seen = new Set<string>();
		for (let day = 0; day < 8; day++) for (const x of assignStations(eight, six, all, day)) seen.add(x.stationId);
		expect(seen.size).toBe(8);
	});

	it('passes over people who are away without moving anyone else', () => {
		const full = assignStations(eight, six, all, 3);
		const without = assignStations(eight, six, (u) => u !== 'c', 3);
		expect(without.find((x) => x.userId === 'c')).toBeUndefined();
		expect(without).toEqual(full.filter((x) => x.userId !== 'c'));
	});

	it('keeps a restricted station for the people allowed on it', () => {
		const stations = eight.map((s) => (s.number === 4 ? { ...s, allowedUserIds: ['a', 'd'] } : s));
		let cleaned = 0;
		for (let day = 0; day < 40; day++) {
			const r = assignStations(stations, six, all, day);
			expect(r).toHaveLength(6);
			const who = r.find((x) => x.stationId === 'ws4')?.userId;
			if (who) {
				cleaned++;
				expect(['a', 'd']).toContain(who);
			}
		}
		expect(cleaned).toBeGreaterThan(0);
	});

	it('leaves a restricted station alone when nobody allowed is on the roster', () => {
		const stations = eight.map((s) => (s.number === 4 ? { ...s, allowedUserIds: [] } : s));
		for (let day = 0; day < 16; day++) expect(assignStations(stations, six, all, day).some((x) => x.stationId === 'ws4')).toBe(false);
	});

	it('shares out who goes without when there are more people than stations', () => {
		const three = eight.slice(0, 3);
		const without = new Set<string>();
		for (let day = 0; day < 6; day++) {
			const r = assignStations(three, six, all, day);
			expect(r).toHaveLength(3);
			for (const u of six) if (!r.some((x) => x.userId === u)) without.add(u);
		}
		expect(without.size).toBe(6);
	});

	it('leaves a carried station with its person and gives that person nothing new', () => {
		const r = assignStations(eight, six, all, 0, [{ stationId: 'ws1', userId: 'c' }, { stationId: 'ws2', userId: null }]);
		expect(r.some((x) => x.userId === 'c')).toBe(false);
		expect(r.some((x) => x.stationId === 'ws1' || x.stationId === 'ws2')).toBe(false);
		expect(r).toHaveLength(5);
	});

	it('returns nothing with no stations or nobody on the roster', () => {
		expect(assignStations([], six, all, 1)).toEqual([]);
		expect(assignStations(eight, [], all, 1)).toEqual([]);
		expect(assignStations(eight, six, () => false, 1)).toEqual([]);
	});
});

describe('who may clean a station', () => {
	it('is anyone by default, and while the chemistry bench is not set', () => {
		expect(allowedUsernamesFor({ stationNumber: 3 }, null)).toBeNull();
		expect(allowedUsernamesFor({ stationNumber: 3 }, undefined)).toBeNull();
	});
	it('is the chemistry bench people for the station set as the bench', () => {
		expect(allowedUsernamesFor({ stationNumber: 3 }, 3)).toEqual(CHEMISTRY_BENCH_USERNAMES);
		expect(allowedUsernamesFor({ stationNumber: 2 }, 3)).toBeNull();
	});
	it("prefers the station's own list", () => {
		expect(allowedUsernamesFor({ stationNumber: 3, allowedUsernames: ['Nick ', '@zane'] }, 3)).toEqual(['nick', 'zane']);
	});
	it('cleans username text', () => {
		expect(cleanUsernames('Jacob, andres  @Rachel;jacob')).toEqual(['jacob', 'andres', 'rachel']);
		expect(cleanUsernames(undefined)).toEqual([]);
	});
});

describe('checklist, photo and item text', () => {
	it('reads one checklist line per row and drops bullets and blanks', () => {
		expect(cleanChecklist('- Clear surfaces\n\n* Return tools\n[ ] Empty bin\r\n  Wipe down  ')).toEqual(['Clear surfaces', 'Return tools', 'Empty bin', 'Wipe down']);
	});
	it('accepts https links and site paths only', () => {
		expect(cleanPhotoUrl(' https://example.com/a.jpg ')).toBe('https://example.com/a.jpg');
		expect(cleanPhotoUrl('/api/files/abc')).toBe('/api/files/abc');
		expect(cleanPhotoUrl('http://example.com/a.jpg')).toBeNull();
		expect(cleanPhotoUrl('javascript:alert(1)')).toBeNull();
		expect(cleanPhotoUrl('//evil.example/a.jpg')).toBeNull();
		expect(cleanPhotoUrl('')).toBeNull();
	});
	it('names the item after the station and its label', () => {
		expect(stationItemTitle({ title: 'Workstation 1', label: 'SPU station (Geonosis)', rotation: 'one_per_person' })).toBe('Clean Workstation 1 — SPU station (Geonosis)');
		expect(stationItemTitle({ title: 'Workstation 2', rotation: 'one_per_person' })).toBe('Clean Workstation 2');
		expect(stationItemTitle({ title: 'Record end-of-day note', rotation: 'everyone' })).toBe('Record end-of-day note');
	});
	it('puts the checklist and the photo in the description', () => {
		const d = stationDescription({ instructions: 'Leave it ready.', checklist: ['Clear surfaces', 'Wipe down'], photoUrl: 'https://example.com/a.jpg' }, 'Every weekday', '2026-12-30');
		expect(d).toBe('Leave it ready.\nChecklist:\n- Clear surfaces\n- Wipe down\nPhoto of the clean state: https://example.com/a.jpg\nSchedule: Every weekday\nDue 2026-12-30');
		expect(stationDescription({}, '', '2026-12-30')).toBe('Due 2026-12-30');
	});
	it('round-trips per-person schedule ids', () => {
		expect(baseScheduleId(perPersonScheduleId('eod', 'u1'))).toBe('eod');
		expect(baseScheduleId('ws1')).toBe('ws1');
	});
});
