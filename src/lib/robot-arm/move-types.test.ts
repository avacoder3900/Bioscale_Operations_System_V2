import { describe, expect, it } from 'vitest';
import {
	ALL_SELECTED,
	MOVE_GROUPS,
	NO_ROWS,
	buildMoveQuery,
	groupKindQuery,
	groupOfKind,
	legacyMoveSelection,
	moveGroup,
	moveSelectionQuery,
	parseMoveSelection,
	toggleChip,
	type MoveSelection
} from './move-types';

describe('Movement Log type groups', () => {
	it('puts each kind in its group, by device', () => {
		expect(groupOfKind('arm', 'jog')?.id).toBe('arm:servo');
		expect(groupOfKind(undefined, 'hold')?.id).toBe('arm:whole');
		expect(groupOfKind('ot2', 'aspirate')?.id).toBe('ot2:liquid');
		expect(groupOfKind('ot2', 'moveToCoordinates')?.id).toBe('ot2:movement');
		expect(groupOfKind('ot2', 'dropTipInPlace')?.title).toBe('Tips');
	});
	it('sends an unnamed OT-2 kind to Other, and an unknown arm kind nowhere', () => {
		expect(groupOfKind('ot2', 'heaterShaker/setTargetTemperature')?.id).toBe('ot2:other');
		expect(groupOfKind('arm', 'mystery')).toBeNull();
	});
	it('queries a group by its kinds, and Other by every kind no group names', () => {
		expect(groupKindQuery(moveGroup('ot2:tips')!)).toEqual({ $in: ['pickUpTip', 'dropTip', 'dropTipInPlace'] });
		const other = groupKindQuery(moveGroup('ot2:other')!) as { $nin: string[] };
		expect(other.$nin).toContain('aspirate');
		expect(other.$nin).not.toContain('jog');
	});
	it('names no kind twice within a device', () => {
		for (const d of ['arm', 'ot2']) {
			const kinds = MOVE_GROUPS.filter((g) => g.device === d).flatMap((g) => g.kinds);
			expect(new Set(kinds).size).toBe(kinds.length);
		}
		expect(moveGroup('nope')).toBeNull();
	});
});

const FIRE = ['fire', 'conveyor'];
const sp = (s: string) => new URLSearchParams(s);
const NON_ARM = ['ot2', 'link', 'gpio', 'video'];

describe('Movement Log chip sets in the URL', () => {
	it('reads no params as everything on', () => {
		expect(parseMoveSelection(sp(''))).toEqual(ALL_SELECTED);
	});
	it('reads comma lists, in the chips order, and every chip as all', () => {
		expect(parseMoveSelection(sp('devices=ot2,arm&groups=ot2:liquid,arm:servo&servos=3,1'))).toEqual({
			devices: ['arm', 'ot2'],
			groups: ['arm:servo', 'ot2:liquid'],
			servos: [1, 3]
		});
		expect(parseMoveSelection(sp('devices=arm,ot2,link,gpio,video&servos=1,2,3,4,5,6')).devices).toBeNull();
		expect(parseMoveSelection(sp('servos=1,2,3,4,5,6')).servos).toBeNull();
	});
	it('reads an empty list as none, and drops junk', () => {
		expect(parseMoveSelection(sp('devices=&groups=&servos='))).toEqual({ devices: [], groups: [], servos: [] });
		expect(parseMoveSelection(sp('devices=arm,nope,,ot2')).devices).toEqual(['arm', 'ot2']);
		expect(parseMoveSelection(sp('devices=nope&groups=x:y&servos=9,abc')).devices).toBeNull();
		expect(parseMoveSelection(sp('servos=9,abc')).servos).toBeNull();
		expect(parseMoveSelection(sp('servos=0,2.5,7,2')).servos).toEqual([2]);
	});
	it('still reads old single device, group and servo links', () => {
		expect(parseMoveSelection(sp('device=ot2'))).toEqual({ devices: ['ot2'], groups: null, servos: null });
		expect(parseMoveSelection(sp('group=ot2:liquid'))).toEqual({ devices: ['ot2'], groups: ['ot2:liquid'], servos: null });
		expect(parseMoveSelection(sp('servo=2'))).toEqual({ devices: ['arm'], groups: null, servos: [2] });
		expect(parseMoveSelection(sp('device=bad&group=bad&servo=9'))).toEqual(ALL_SELECTED);
		// The new lists win over the old single ones.
		expect(parseMoveSelection(sp('device=ot2&devices=arm')).devices).toEqual(['arm']);
	});
	it('writes the lists back with readable commas', () => {
		const sel = parseMoveSelection(sp('devices=arm,ot2&groups=ot2:liquid,arm:servo'));
		expect(moveSelectionQuery(sel)).toEqual(['devices=arm,ot2', 'groups=arm:servo,ot2:liquid']);
		expect(moveSelectionQuery({ devices: [], groups: null, servos: null })).toEqual(['devices=']);
		expect(moveSelectionQuery(ALL_SELECTED)).toEqual([]);
	});
	it('toggles one chip, from all on and back', () => {
		const all = [1, 2, 3];
		expect(toggleChip(null, all, 2)).toEqual([1, 3]);
		expect(toggleChip([1, 3], all, 2)).toBeNull();
		expect(toggleChip([1], all, 1)).toEqual([]);
		expect(toggleChip([], all, 3)).toEqual([3]);
	});
});

describe('Movement Log query', () => {
	const q = (sel: Partial<MoveSelection>, o: Parameters<typeof buildMoveQuery>[1] = {}) =>
		buildMoveQuery({ ...ALL_SELECTED, ...sel }, { fireKinds: FIRE, ...o });

	it('has no device condition with everything on', () => {
		expect(q({})).toEqual({});
		expect(q({}, { sinceMinutes: 60, now: 3_600_000 })).toEqual({ at: { $gte: new Date(0) } });
	});
	it('matches one device as before', () => {
		expect(q({ devices: ['ot2'] })).toEqual({ device: 'ot2' });
		expect(q({ devices: ['arm'] })).toEqual({ device: { $nin: NON_ARM } });
	});
	it('matches several devices with $in, or $nin when the arm is one', () => {
		expect(q({ devices: ['ot2', 'gpio'] })).toEqual({ device: { $in: ['ot2', 'gpio'] } });
		expect(q({ devices: ['arm', 'ot2'] })).toEqual({ device: { $nin: ['link', 'gpio', 'video'] } });
	});
	it('matches nothing with no device, no type or no servo on', () => {
		expect(q({ devices: [] })).toEqual(NO_ROWS);
		expect(q({ groups: [] }, { sinceMinutes: 60, now: 3_600_000 })).toEqual({ at: { $gte: new Date(0) }, ...NO_ROWS });
		expect(q({ devices: ['arm'], servos: [] })).toEqual(NO_ROWS);
	});
	it('combines several groups of one device into one $in', () => {
		expect(q({ devices: ['ot2'], groups: ['ot2:tips', 'ot2:wait'] })).toEqual({
			device: 'ot2',
			kind: { $in: ['pickUpTip', 'dropTip', 'dropTipInPlace', 'waitForDuration', 'waitForResume', 'delay'] }
		});
	});
	it('reads Other with other groups as every kind but the off groups', () => {
		const r = q({ devices: ['ot2'], groups: ['ot2:other', 'ot2:tips'] }) as { kind: { $nin: string[] } };
		expect(r.kind.$nin).toContain('aspirate');
		expect(r.kind.$nin).not.toContain('pickUpTip');
		expect(r.kind.$nin).not.toContain('jog');
		const only = q({ devices: ['ot2'], groups: ['ot2:other'] }) as { kind: { $nin: string[] } };
		expect(only.kind.$nin).toContain('pickUpTip');
	});
	it('builds an $or across devices with their own groups', () => {
		const r = q({ groups: ['ot2:liquid', 'arm:servo', 'ot2:other', ...['link:hop', 'link:drive', 'link:handshake']] }) as { $or: Record<string, unknown>[] };
		expect(r.$or).toHaveLength(3);
		expect(r.$or[0]).toEqual({ device: 'link' });
		expect(r.$or[1]).toEqual({ device: { $nin: NON_ARM }, kind: { $in: ['move', 'jog'] } });
		expect(r.$or[2]).toMatchObject({ device: 'ot2' });
		expect((r.$or[2].kind as { $nin: string[] }).$nin).toContain('pickUpTip');
		expect((r.$or[2].kind as { $nin: string[] }).$nin).not.toContain('aspirate');
	});
	it('narrows only the arm by servo', () => {
		expect(q({ devices: ['arm'], servos: [2] })).toEqual({
			device: { $nin: NON_ARM },
			$or: [{ servo: 2 }, { 'goals.2': { $exists: true } }, { servo: null, goals: null, kind: { $nin: FIRE } }]
		});
		const r = q({ devices: ['arm', 'ot2'], servos: [1, 3] }) as { $or: Record<string, unknown>[] };
		expect(r.$or[0]).toEqual({ device: 'ot2' });
		expect(r.$or[1]).toMatchObject({ device: { $nin: NON_ARM } });
		expect((r.$or[1].$or as unknown[])[0]).toEqual({ servo: { $in: [1, 3] } });
	});
	it('lets an exact type win over the groups', () => {
		expect(q({ devices: ['ot2'], groups: ['ot2:tips'] }, { kind: 'aspirate' })).toEqual({ kind: 'aspirate', device: 'ot2' });
		expect(q({}, { kind: 'aspirate' })).toEqual({ kind: 'aspirate' });
	});
	it('reads old single params the same as before', () => {
		expect(q(legacyMoveSelection({ group: 'ot2:liquid' }))).toEqual({ device: 'ot2', kind: groupKindQuery(moveGroup('ot2:liquid')!) });
		expect(q(legacyMoveSelection({ device: 'link' }))).toEqual({ device: 'link' });
		expect(q(legacyMoveSelection({ servo: 4 }))).toMatchObject({ device: { $nin: NON_ARM }, $or: [{ servo: 4 }, { 'goals.4': { $exists: true } }, {}] });
		expect(q(legacyMoveSelection({ group: 'ot2:other' }))).toEqual({ device: 'ot2', kind: groupKindQuery(moveGroup('ot2:other')!) });
	});
});
