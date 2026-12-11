/**
 * Floor write API permissions, group 'sessions'. Each entry is one definePermission(...)
 * (see ../define.ts and logs.ts for a worked example). Only this group's own
 * agent edits this file; permissions/index.ts already includes it.
 *
 * Empty on purpose (Wave 2, 2026-12-11). The floor never writes a session to Atlas:
 * login, the per-request session check and logout already go to the cloud's own
 * routes (Read-Only Floor), which make, renew and delete the Session row on the cloud:
 *
 *   POST /api/agent/floor/login     username + password, rate limited; the cloud makes the session
 *   POST /api/agent/floor/session   the session id (SHA-256 of the cookie token), checked and renewed
 *   POST /api/agent/floor/logout    the session id, deleted
 *
 * They are locked with FLOOR_SYNC_KEY (a shared key), not the device signature. A
 * permission here would only re-wrap them, and the Floor Write API's own check needs
 * a live session (actor.sessionId), which login cannot have yet. The next step is to
 * add the device signature (signing.ts) to those three routes as a second check.
 */
import type { FloorPermission } from '../define';

export const sessions: FloorPermission[] = [];
