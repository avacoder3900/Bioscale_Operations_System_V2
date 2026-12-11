/**
 * The robot menu on the Run card and on Calibrate › Stage (Robot Arm Sets,
 * 2026-12-10): it picks a Set; with no Set row it is the robot list as before.
 */
export interface RobotMenuItem {
	value: string;
	name: string;
	on: boolean;
}

export function robotMenuItems(
	sets: { _id: string; name: string }[],
	setId: string | null,
	robots: { _id: string; name: string }[],
	robotId: string | null
): RobotMenuItem[] {
	return sets.length > 0
		? sets.map((s) => ({ value: s._id, name: s.name, on: s._id === setId }))
		: robots.map((r) => ({ value: r._id, name: r.name, on: r._id === robotId }));
}
