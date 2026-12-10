import { describe, expect, it } from 'vitest';
import { RobotArmSet } from './robot-arm-set';

// The Set document shape (2026-12-10), checked against the real schema with no database.

const set1 = {
	number: 1,
	name: 'Robot 3 B07 Set',
	opentron: { robotId: '2vIu0fzsbqzkZ7_Zjj3h2', name: 'Robot 3 B07' },
	arm: { name: 'Robot 3 B07 Robot Arm' },
	armPi: { name: 'Robot 3 B07 Robot Arm Pi', deviceId: 'robot-arm-pi', hostname: 'alejandrospi3' },
	cameras: [{ name: 'external' }],
	controls: [
		{ kind: 'solenoid', name: 'Bottom Solenoid', gpio: 17 },
		{ kind: 'solenoid', name: 'Top Solenoid', gpio: 27 },
		{ kind: 'conveyor', name: 'Conveyor Belt', gpio: 22, pin: 15 }
	]
};

describe('RobotArmSet schema', () => {
	it('accepts Set 1 with a nanoid _id and no ObjectId on any subdocument', async () => {
		const doc = new RobotArmSet(set1);
		await expect(doc.validate()).resolves.toBeUndefined();
		const o = JSON.parse(JSON.stringify(doc.toObject()));
		expect(typeof o._id).toBe('string');
		for (const sub of [o.opentron, o.arm, o.armPi, ...o.cameras, ...o.controls]) expect(sub._id).toBeUndefined();
		expect(o.controls[0]).toEqual({ kind: 'solenoid', name: 'Bottom Solenoid', gpio: 17, pin: null });
	});

	it('takes any control kind without a schema change', async () => {
		const doc = new RobotArmSet({ ...set1, controls: [{ kind: 'vacuum_pump', name: 'Pump', gpio: 5 }] });
		await expect(doc.validate()).resolves.toBeUndefined();
	});

	it('needs the Opentron robot id and the Pi device id', async () => {
		await expect(new RobotArmSet({ ...set1, opentron: { name: 'x' } }).validate()).rejects.toThrow(/robotId/);
		await expect(new RobotArmSet({ ...set1, armPi: { name: 'x' } }).validate()).rejects.toThrow(/deviceId/);
	});

	it('hides the Pi key hash from queries and indexes the Opentron, the Pi and the number uniquely', () => {
		expect((RobotArmSet.schema.path('armPi.keyHash') as unknown as { options: { select?: boolean } }).options.select).toBe(false);
		const idx = RobotArmSet.schema.indexes().map(([k, o]: [Record<string, unknown>, Record<string, unknown>]) => [Object.keys(k)[0], o.unique]);
		expect(idx).toEqual([
			['opentron.robotId', true],
			['armPi.deviceId', true],
			['number', true]
		]);
	});
});
