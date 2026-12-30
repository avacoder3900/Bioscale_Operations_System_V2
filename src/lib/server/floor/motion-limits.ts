/** A verified run's snapshot (~480 px JPEG) rides in motion.verifiedRun's result; the body is at most 64 KB. */
export const MAX_SNAPSHOT_CHARS = 40_000;

/** The floor server sends motion.floorHeartbeat this often. */
export const FLOOR_HEARTBEAT_MS = 30_000;
/** Off the floor, a floor heartbeat newer than this means the floor is alive (robotControl 'floor' refuses moves). */
export const FLOOR_ALIVE_MS = 90_000;
/** floor_liveness rows are thrown away (TTL) this long after they were written. */
export const FLOOR_LIVENESS_TTL_MS = 60 * 60_000;
