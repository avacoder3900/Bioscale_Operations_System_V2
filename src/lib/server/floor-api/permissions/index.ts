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
// Floor Write API Wave 3, Robot Arm: the Run page's fill lot and Batch Note (group 'runs').
import { armRuns } from './arm-runs';

export const PERMISSIONS_BY_GROUP: Readonly<Record<PermissionGroup, readonly FloorPermission[]>> = { runs: [...runs, ...armRuns], motion, opentron, logs, sessions, settings, records };
