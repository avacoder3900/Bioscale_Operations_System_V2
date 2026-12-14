/**
 * Floor write API permissions, group 'settings' (wave 2, 2026-12-11): the Teach
 * library, calibrations and the Robot Arm settings. One kind of record per
 * permission (../record-permissions.ts): create<Noun> / update<Noun> /
 * save<Noun> / archive<Noun>, each one record by id, written only through
 * ctx.helpers.
 *
 * Never a delete: Teach Delete still goes to the R2 30-day trash (the floor
 * uploads the copy itself), and the record is archived in place instead of
 * removed. Play and check stamps (lastPlay, lastCheck, homeStopRunId) belong
 * to the motion group and are left out of every schema here.
 *
 * Only this group's own agent edits this file; permissions/index.ts already includes it.
 */
import type { FloorPermission } from '../define';
import { recordPermissions } from '../record-permissions';
import type { ModelLike } from '../helpers';
import { RobotArmPose } from '../../db/models/robot-arm-pose';
import { RobotArmMoveSet } from '../../db/models/robot-arm-move-set';
import { RobotArmSequence } from '../../db/models/robot-arm-sequence';
import { RobotArmTag } from '../../db/models/robot-arm-tag';
import { RobotArmTagCalibration } from '../../db/models/robot-arm-tag-calibration';
import { RobotArmHome } from '../../db/models/robot-arm-home';
import { RobotArmPoseCalibration } from '../../db/models/robot-arm-pose-calibration';
import { ArmWaxFillCalibration } from '../../db/models/arm-wax-fill-calibration';
import { OpentronsScannerPositionSet } from '../../db/models/opentrons-scanner-position-set';
import { TipCalibratorFixture } from '../../db/models/tip-calibrator-fixture';
import { RobotLabwareOffset, ArmLineLabwareOffset } from '../../db/models/robot-labware-offset';
import { ArmWaxFillSettings } from '../../db/models/arm-wax-fill-settings';
import { RobotArmCameraPreset } from '../../db/models/robot-arm-camera-preset';
import { RobotArmArchiveEntry } from '../../db/models/robot-arm-archive-entry';

/** The R2 trash rows a Teach restore closes (wave 3). */
const TRASH = RobotArmArchiveEntry as ModelLike;

const PLAY = ['lastPlay'];

export const settings: FloorPermission[] = [
	// ── Teach library ─────────────────────────────────────────────────────────
	// Save, Duplicate (a new record), Rename, edit, Delete (archive), Import From Another Set (creates).
	// Restore (wave 3): back from the trash in place (restoreById), its trash rows closed.
	...recordPermissions({ group: 'settings', noun: 'Pose', model: RobotArmPose, omit: PLAY, create: { perMin: 120 }, update: { perMin: 120 }, archive: { perMin: 120 }, restore: { perMin: 120, entries: TRASH } }),
	...recordPermissions({ group: 'settings', noun: 'MoveSet', model: RobotArmMoveSet, omit: PLAY, create: { perMin: 60 }, update: { perMin: 120 }, archive: { perMin: 60 }, restore: { perMin: 60, entries: TRASH } }),
	// Save To Pi appends to savedAs (push).
	...recordPermissions({ group: 'settings', noun: 'Sequence', model: RobotArmSequence, omit: PLAY, create: {}, update: { perMin: 120 }, archive: {}, restore: { entries: TRASH } }),

	// ── Calibration ───────────────────────────────────────────────────────────
	...recordPermissions({ group: 'settings', noun: 'Tag', model: RobotArmTag, create: {}, update: {}, archive: {} }),
	// Save (create), supersede the earlier ones and Retire (update status), Update Homing, the trash (archive).
	...recordPermissions({
		group: 'settings',
		noun: 'TagCalibration',
		model: RobotArmTagCalibration,
		omit: ['lastCheck', 'homeStopRunId'],
		create: { perMin: 30, maxBodyBytes: 256 * 1024 },
		update: { perMin: 60 },
		archive: { perMin: 60, statuses: ['superseded'] }
	}),
	// The one shared Home (_id 'home').
	...recordPermissions({ group: 'settings', noun: 'Home', model: RobotArmHome, save: { perMin: 30 } }),
	// Pose camera references and their tolerances.
	...recordPermissions({
		group: 'settings',
		noun: 'PoseCalibration',
		model: RobotArmPoseCalibration,
		omit: ['lastCheck'],
		create: { perMin: 30, maxBodyBytes: 256 * 1024 },
		update: { perMin: 60 },
		archive: { perMin: 60, statuses: ['superseded'] },
		// Restored with its pose (wave 3); `status` puts back what the R2 copy had.
		restore: { perMin: 120, statuses: ['active', 'superseded'] }
	}),
	// Arm wax fill calibration, one record per robot (_id = the robot's id).
	...recordPermissions({ group: 'settings', noun: 'WaxFillCalibration', model: ArmWaxFillCalibration, save: { perMin: 60 } }),
	...recordPermissions({ group: 'settings', noun: 'ScannerPositionSet', model: OpentronsScannerPositionSet, create: { perMin: 20 }, update: { perMin: 60 } }),
	...recordPermissions({ group: 'settings', noun: 'TipCalibratorFixture', model: TipCalibratorFixture, create: { perMin: 20 }, update: { perMin: 60 } }),
	// Rack offsets: one record per robot + rack; Save is a create or an update, Revert an update.
	...recordPermissions({ group: 'settings', noun: 'LabwareOffset', model: RobotLabwareOffset, create: { perMin: 30 }, update: { perMin: 60 } }),
	...recordPermissions({ group: 'settings', noun: 'ArmLineLabwareOffset', model: ArmLineLabwareOffset, create: { perMin: 30 }, update: { perMin: 60 } }),

	// ── Settings ──────────────────────────────────────────────────────────────
	// arm_wax_fill_settings: Setup, notes, Run animations, conveyor default, step run options (one record per Set).
	...recordPermissions({ group: 'settings', noun: 'WaxFillSettings', model: ArmWaxFillSettings, save: { perMin: 60 } }),
	// Camera presets: create, Save and Last Applied (update), delete (archive).
	...recordPermissions({ group: 'settings', noun: 'CameraPreset', model: RobotArmCameraPreset, create: { perMin: 30 }, update: { perMin: 60 }, archive: { perMin: 30 } })
];
