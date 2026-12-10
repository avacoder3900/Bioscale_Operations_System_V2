/**
 * Movement Log types (2026-11-06) — the broad groups each row's kind falls
 * in, so the log can be narrowed to "every Opentron liquid step" as well as
 * to one exact type ("Aspirate"). Pure: no DB.
 *
 * A group id carries its device ("ot2:liquid"), so picking a group also
 * picks the machine. An OT-2 kind no group names falls in "ot2:other".
 */
import type { MoveDevice } from './ot2-move-log';

export interface MoveGroup {
	id: string;
	device: MoveDevice;
	title: string;
	/** The kinds in the group; empty for the catch-all "Other". */
	kinds: string[];
}

export const MOVE_GROUPS: MoveGroup[] = [
	{ id: 'arm:servo', device: 'arm', title: 'Servo Move', kinds: ['move', 'jog'] },
	{ id: 'arm:whole', device: 'arm', title: 'Whole Arm Move', kinds: ['jog_cartesian', 'hold'] },
	{ id: 'arm:torque', device: 'arm', title: 'Torque', kinds: ['torque_on', 'torque_off'] },
	{ id: 'arm:playback', device: 'arm', title: 'Playback', kinds: ['play', 'record', 'leader', 'task'] },
	{ id: 'arm:loop', device: 'arm', title: 'Loop Step', kinds: ['loop_step'] },
	{ id: 'arm:stop', device: 'arm', title: 'Stop', kinds: ['stop'] },
	{ id: 'arm:reading', device: 'arm', title: 'Servo Reading', kinds: ['reading_before', 'reading_after'] },
	// 2026-11-10: where each play left the arm, and each pose save against where the arm was ($lib/robot-arm/arrival).
	{ id: 'arm:arrival', device: 'arm', title: 'Arrival', kinds: ['arrival'] },
	{ id: 'arm:pose', device: 'arm', title: 'Pose Saved', kinds: ['pose_save'] },
	{ id: 'arm:fire', device: 'arm', title: 'Conveyor Belt And Trapdoor Solenoids', kinds: ['fire', 'fire_sequence', 'conveyor', 'conveyor_stop', 'fires_play', 'fires_stop'] },
	{ id: 'arm:scan', device: 'arm', title: 'Chute Barcode Scan', kinds: ['chute_scan'] },
	{
		id: 'ot2:movement',
		device: 'ot2',
		title: 'Movement',
		kinds: ['moveToWell', 'moveToCoordinates', 'moveRelative', 'moveToAddressableArea', 'moveToAddressableAreaForDropTip', 'home', 'retractAxis', 'moveLabware']
	},
	{
		id: 'ot2:liquid',
		device: 'ot2',
		title: 'Liquid',
		kinds: ['aspirate', 'dispense', 'aspirateInPlace', 'dispenseInPlace', 'blowout', 'blowOut', 'blowOutInPlace', 'touchTip', 'mix', 'airGapInPlace', 'prepareToAspirate']
	},
	{ id: 'ot2:tips', device: 'ot2', title: 'Tips', kinds: ['pickUpTip', 'dropTip', 'dropTipInPlace'] },
	{ id: 'ot2:wait', device: 'ot2', title: 'Wait', kinds: ['waitForDuration', 'waitForResume', 'delay'] },
	{
		id: 'ot2:setup',
		device: 'ot2',
		title: 'Setup',
		kinds: ['loadLabware', 'reloadLabware', 'loadPipette', 'loadModule', 'loadLiquid', 'configureForVolume', 'configureNozzleLayout']
	},
	{ id: 'ot2:lights', device: 'ot2', title: 'Lights', kinds: ['setRailLights', 'lights_on', 'lights_off', 'lights'] },
	{ id: 'ot2:comment', device: 'ot2', title: 'Comment', kinds: ['comment'] },
	// 2026-11-10: the run's play / pause / stop (robot side and BIMS's sends) and run-level errors ($lib/robot-arm/run-history).
	{ id: 'ot2:run', device: 'ot2', title: 'Run Control', kinds: ['run_action', 'run_action_sent', 'run_error'] },
	{ id: 'ot2:other', device: 'ot2', title: 'Other', kinds: [] },
	// The link (2026-11-06): every BIMS -> OT-2 hop, through the arm Pi's cable or the queue.
	// ot2_robot_logs (2026-12-10): the robot server's own logs after a hop's 5xx, linked to the hop by moveId.
	{ id: 'link:hop', device: 'link', title: 'OT-2 Hop', kinds: ['ot2_call', 'ot2_robot_logs'] },
	// 2026-11-10: each loop step the arm Pi asked BIMS for, as BIMS and the Pi each saw it. Old rows only: the Protocol loop is retired (2026-12-10).
	{ id: 'link:drive', device: 'link', title: 'Arm Pi Drive Step', kinds: ['drive_received', 'drive_answered', 'pi_drive_step', 'pi_drive_note'] },
	// 2026-11-10: the instruction / announcement handshake as the Pi saw it (read from the Pi when a loop ends).
	{ id: 'link:handshake', device: 'link', title: 'Loop Handshake', kinds: ['pi_loop_event'] },
	// 2026-11-24: every change of the arm Pi's output pins, as the Pi recorded it ($lib/robot-arm/gpio-events).
	{ id: 'gpio:pin', device: 'gpio', title: 'Pin Change', kinds: ['gpio_on', 'gpio_off'] },
	{ id: 'gpio:boot', device: 'gpio', title: 'Service Start', kinds: ['gpio_boot'] },
	{ id: 'gpio:warning', device: 'gpio', title: 'High With No Cause', kinds: ['gpio_unexplained', 'gpio_stuck'] },
	// 2026-12-03: arm camera video and the Pi's heat ($lib/robot-arm/video-events).
	{ id: 'video:stream', device: 'video', title: 'Stream', kinds: ['video_stream_start', 'video_stream_end'] },
	{ id: 'video:viewer', device: 'video', title: 'Viewer', kinds: ['video_view_start', 'video_view_end'] },
	{ id: 'video:heat', device: 'video', title: 'Heat', kinds: ['video_sample', 'video_cooldown', 'video_baseline', 'video_service_start'] },
	{ id: 'video:problem', device: 'video', title: 'Refused Or No Video', kinds: ['video_refused', 'video_auth_refused', 'video_view_fallback'] }
];

const BY_ID = new Map(MOVE_GROUPS.map((g) => [g.id, g]));

export const moveGroup = (id: string | null | undefined): MoveGroup | null => (id ? (BY_ID.get(id) ?? null) : null);

/** The group a row's kind falls in. Arm kinds are all named; an unnamed OT-2 kind is Other. */
export function groupOfKind(device: string | null | undefined, kind: string): MoveGroup | null {
	const d: MoveDevice = device === 'ot2' || device === 'link' || device === 'gpio' || device === 'video' ? device : 'arm';
	return MOVE_GROUPS.find((g) => g.device === d && g.kinds.includes(kind)) ?? (d === 'ot2' ? BY_ID.get('ot2:other')! : null);
}

/** Mongo condition on `kind` for a group: its kinds, or for Other every OT-2 kind no group names. */
export function groupKindQuery(g: MoveGroup): { $in: string[] } | { $nin: string[] } {
	if (g.kinds.length) return { $in: g.kinds };
	return { $nin: MOVE_GROUPS.filter((x) => x.device === g.device).flatMap((x) => x.kinds) };
}
