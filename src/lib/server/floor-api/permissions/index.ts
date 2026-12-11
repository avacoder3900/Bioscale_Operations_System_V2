/**
 * Every floor write API permission, one file per group. Adding a permission
 * means editing only its group's file; this list never changes.
 */
import type { FloorPermission, PermissionGroup } from '../define';
import { runs } from './runs';
import { motion } from './motion';
import { opentron } from './opentron';
import { logs } from './logs';
import { sessions } from './sessions';
import { settings } from './settings';
import { records } from './records';
import { calibrationSettings, calibrationOpentron } from './calibration';

// Wave 3 Area 2 (calibration and scanner): its own file, appended to the groups it belongs to.
settings.push(...calibrationSettings);
opentron.push(...calibrationOpentron);

export const PERMISSIONS_BY_GROUP: Readonly<Record<PermissionGroup, readonly FloorPermission[]>> = { runs, motion, opentron, logs, sessions, settings, records };
