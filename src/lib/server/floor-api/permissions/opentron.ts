/**
 * Floor write API permissions, group 'opentron'. Each entry is one definePermission(...)
 * (see ../define.ts and logs.ts for a worked example). Only this group's own
 * agent edits this file; permissions/index.ts already includes it.
 */
import type { FloorPermission } from '../define';

export const opentron: FloorPermission[] = [];
