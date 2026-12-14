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
// Wave 3 (2026-12-11), area 1: Opentron maintenance and labware, filed under 'opentron'.
import { opentronLab } from './opentron-lab';
opentron.push(...opentronLab);

import { calibrationSettings, calibrationOpentron } from './calibration';

// Wave 3 Area 2 (calibration and scanner): its own file, appended to the groups it belongs to.
settings.push(...calibrationSettings);
opentron.push(...calibrationOpentron);

export const PERMISSIONS_BY_GROUP: Readonly<Record<PermissionGroup, readonly FloorPermission[]>> = { runs, motion, opentron, logs, sessions, settings, records };
