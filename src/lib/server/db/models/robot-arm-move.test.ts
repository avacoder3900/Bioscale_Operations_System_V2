import mongoose from 'mongoose';
import { afterAll, describe, expect, it } from 'vitest';
import { RobotArmMove, robotArmMoveWrites } from './robot-arm-move';

// Movement Log speed (2026-12-10): the device indexes and the write counter, with no database.

const row = { at: new Date(), kind: 'servo', line: 'Servo 1', ok: true };
const prevBuffer = mongoose.get('bufferCommands');

describe('RobotArmMove', () => {
	afterAll(() => {
		mongoose.set('bufferCommands', prevBuffer);
	});

	it('declares the { device, at } and { device, kind, at } indexes beside the existing ones', () => {
		const keys = RobotArmMove.schema.indexes().map(([k]: [Record<string, unknown>]) => JSON.stringify(k));
		expect(keys).toContain(JSON.stringify({ device: 1, at: -1 }));
		expect(keys).toContain(JSON.stringify({ device: 1, kind: 1, at: -1 }));
		expect(keys).toContain(JSON.stringify({ at: -1 }));
	});

	it('counts every attempted write, a failed one too', async () => {
		// No connection and no buffering: the write fails at once, after its pre hooks ran.
		mongoose.set('bufferCommands', false);
		const before = robotArmMoveWrites();
		await expect(new RobotArmMove(row).save()).rejects.toThrow();
		expect(robotArmMoveWrites()).toBe(before + 1);
		await expect(RobotArmMove.insertMany([row, row])).rejects.toThrow();
		expect(robotArmMoveWrites()).toBe(before + 2);
	});
});
