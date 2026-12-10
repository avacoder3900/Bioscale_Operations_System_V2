/**
 * Movement Log device reads (2026-12-10).
 *
 * Reads every active OT-2's new commands, the arm Pi's pin changes and the
 * arm camera's video events into robot_arm_moves, side by side. The page
 * shows the log from the database first and calls this afterwards
 * (moves/sync), so a slow bridge never holds up the first paint.
 *
 * Per Robot Arm Set (2026-12-10): the pin changes and video log come from
 * the picked Set's Pi. Every active OT-2 is still read, as before: an OT-2
 * in no Set is logged only from here.
 */
import { connectDB, OpentronsRobot, robotArmMoveWrites } from '$lib/server/db';
import { syncOt2Robot, type Ot2SyncResult } from '$lib/server/ot2-move-log';
import { syncGpioEvents, type GpioSyncResult } from '$lib/server/robot-arm-gpio-events';
import { syncVideoEvents, type VideoSyncResult } from '$lib/server/robot-arm-video-events';
import type { RobotArmSetLike } from '$lib/server/robot-arm-set';

export interface MoveLogSync {
	ot2: Ot2SyncResult[];
	gpio: GpioSyncResult | null;
	video: VideoSyncResult | null;
	/** A robot_arm_moves write was attempted meanwhile: the page should read again. */
	wrote: boolean;
}

/** `set` left out = the default Set's Pi. */
export async function syncMoveLogDevices(set?: RobotArmSetLike | null): Promise<MoveLogSync> {
	await connectDB();
	const before = robotArmMoveWrites();
	const gpioRead = syncGpioEvents({ timeoutMs: 4000, set });
	const videoRead = syncVideoEvents({ timeoutMs: 4000, set });
	const robots = (await OpentronsRobot.find({ isActive: { $ne: false } }).select('_id').lean()) as { _id: string }[];
	const ot2 = await Promise.all(robots.map((r) => syncOt2Robot(String(r._id), { budgetMs: 6000 })));
	const [gpio, video] = await Promise.all([gpioRead, videoRead]);
	const wrote = robotArmMoveWrites() !== before || ot2.some((r) => r.logged > 0);
	return { ot2, gpio, video, wrote };
}
