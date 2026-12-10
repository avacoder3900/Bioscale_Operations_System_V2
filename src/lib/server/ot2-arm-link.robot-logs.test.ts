import { describe, expect, it } from 'vitest';
import { RobotArmMove } from './db/models';

// robot_arm_moves is an immutable log (applyImmutableMiddleware). The real
// model, no database: the middleware runs before anything is sent.

describe('robot_arm_moves immutability (real model middleware)', () => {
	it('blocks an update of a Movement Log row', async () => {
		await expect(
			RobotArmMove.updateOne({ _id: 'row-1' }, { $set: { 'detail.robotLogs': { 'server.log': 'x' } } })
		).rejects.toThrow('Immutable log documents cannot be modified');
	});

	it('so the old attachRobotLogs write (updateOne(...).catch(() => null)) was lost without a trace', async () => {
		const result = await RobotArmMove.updateOne({ _id: 'row-1' }, { $set: { 'detail.robotLogs': {}, 'detail.robotLogsAt': new Date() } }).catch(() => null);
		expect(result).toBeNull();
	});
});
