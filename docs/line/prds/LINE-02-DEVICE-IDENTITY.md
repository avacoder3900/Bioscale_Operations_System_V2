# LINE-02 — Device Identity and Authentication for Lab Devices

**Status:** Draft, 2026-11-23
**Owner:** Jacob
**Charter:** [`docs/line/README.md`](../README.md) · **Architecture:** [LINE-00](LINE-00-ARCHITECTURE.md)
**Depends on:** —
**Depended on by:** LINE-03 (every Line API v1 route authenticates through this), LINE-04 (LC key handling), LINE-10 (device admin pages), LINE-11 (version reporting)

---

## 1. Summary

Line traffic (`/api/line/v1/*`) gets per-device identity instead of the shared `AGENT_API_KEY` / `ROBOT_ARM_API_KEY`.
Each line and each device on it is registered in BIMS (`lines`, `line_devices`). A device that talks to the cloud —
in v1 only the line controller — holds an **Ed25519 private key it generated itself**; BIMS stores only the public key
and verifies a signature over every request (method, path, time, nonce, body hash). Devices behind the LC (arm Pi,
OT-2, Picos, scanner) are registered for identity and version tracking but hold no cloud credential (`via-lc`); the LC
asserts their `deviceId` in events, and BIMS accepts only `deviceId`s registered to that LC's line. Keys are enrolled
with a one-time code, rotated by the device itself with an overlap window, and revoked instantly by an admin. Existing
device credentials are untouched for existing endpoints; the shared keys are simply never accepted on line routes.

## 2. Goals

- G1. Every line request is attributable to exactly one registered device and one line.
- G2. A BIMS database leak does not let anyone impersonate a device (no shared or symmetric secret stored server-side).
- G3. A copied request cannot be replayed, and a request body cannot be altered in transit without detection.
- G4. Revoking a device or key takes effect on the next request (≤ 30 s with caching).
- G5. Event `deviceId`s are bound to the authenticated line; one line can never write events "as" another line's device.
- G6. No change to any existing endpoint's authentication.

## 3. Non-goals

- Device ↔ LC authentication on the lab LAN (LINE-04/05/08 decide; v1 assumes the isolated line segment, HA-02b).
- Replacing `AGENT_API_KEY`, `ROBOT_ARM_API_KEY`, `STATION_AGENT_KEY`, fleet keys, or capture-station `jwtSecret`s on
  their current endpoints (PERM-05 rollout continues independently).
- Operator authentication on the floor (badge/PIN roster in the job package, LINE-03/09).
- mTLS. Vercel terminates TLS and does not expose client certificates to functions (inferred from platform behaviour;
  not relied on).

## 4. Background

### 4.1 Credentials in use today

| Who | Credential | Where checked | Notes |
|---|---|---|---|
| Agents, MCP, legacy scripts | `AGENT_API_KEY` (shared) | `requireAgentApiKey`, `src/lib/server/api-auth.ts:10-33` (char-by-char timing-safe compare; accepts `x-api-key`, `x-agent-api-key`, `Authorization: Bearer`) | Read access to most of the DB (PERM-05 motivation) |
| Device fleets (scanner, OT-2 bridge, Mocreo, Particle, station) | per-fleet env key, *or* the shared agent key until `<FLEET>_STRICT=true` | `verifyFleetKey`, `src/lib/server/fleet-keys.ts:103-121` | Fleet-level, not device-level; additive rollout |
| Capture stations | `STATION_AGENT_KEY` (fleet) + per-station `jwtSecret` | `requireStationAgentKey`, `src/lib/server/auth/station-agent-key.ts:19-40`; secret minted at registration `src/routes/api/cv/stations/register/+server.ts:104-143`, rotated `src/routes/api/cv/stations/[id]/rotate-secret/+server.ts` | `jwtSecret` is **plaintext at rest** (`src/lib/server/db/models/capture-station.ts:55-58`) and used for BIMS-minted 5-min HS256 JWTs (`src/routes/api/cv/stations/[id]/token/+server.ts`) |
| Arm Pi | `ROBOT_ARM_API_KEY` (shared, both directions) | Pi→BIMS: `isArmPiKey`, `src/lib/server/arm-loop-drive.ts:46-53` (drive, ot2-commands) and `keyMatches` in `src/routes/api/robot-arm/tunnel/+server.ts:24-30`; BIMS→Pi: `armFetchJson`/`robotArmFetchRaw`, `src/lib/server/robot-arm-client.ts:380-450` | BIMS sends the key to whatever tunnel URL the Pi registered, hence the `*.trycloudflare.com` allow-list (`tunnel/+server.ts:21,38`) |
| Consumer apps (BIMS API v1) | one key per app | `appForKey`/`requireApp`, `src/lib/server/bims-api/auth.ts:33-56` (SHA-256 digests compared with `timingSafeEqual`; refuses a v1 key equal to a foreign key) | Separate trust domain — the model LINE-02 follows |

### 4.2 Constraints from the rest of the system

- `hasApiKeyMaterial` (`src/lib/server/route-policy.ts:64-73`) classifies a request as machine surface if it carries
  `x-api-key`, `x-agent-api-key`, `x-station-agent-key`, **`authorization`**, `?key=` or `/api/mcp/k/`. Machine
  requests skip the session route policy (`:115`). Putting the line signature in the `Authorization` header therefore
  needs **no route-policy change**.
- `hooks.server.ts` lets `/api/*` through without a session (`src/hooks.server.ts:37-42`); each API route authenticates
  itself.
- PERM-05 (`src/lib/server/machine-actor.ts:1-22`): machines never hold permissions and never reach admin gates;
  every machine write names a human. Line devices follow this: scopes are not permissions.
- Starlink uplink, outbound only (LINE-00 D-04): nothing in this design requires BIMS to reach the device.
- Lab clocks can be wrong after a power loss (Pi-class hosts often have no RTC; HA-02a).

## 5. Credential choice

| Criterion | Ed25519 request signing | Per-device rotated bearer tokens, stored hashed |
|---|---|---|
| Server-side secret at rest | none (public key only) | SHA-256 hash (safe against DB leak if token is ≥ 128 bits) |
| Replay of a captured request | prevented (ts + nonce in signature) | possible within token lifetime unless a nonce scheme is added |
| Body integrity / non-repudiation of event batches | yes — signature covers body hash; batches are provably from that key (useful for ISO 13485 §4.2.5 record integrity) | no (TLS only) |
| Leak via logs/proxies | signature useless outside its ts window and nonce | token usable until rotated |
| Implementation cost | Node `crypto.verify` supports Ed25519 natively; Python `cryptography` (already a common dep; inferred available on Pi OS) | trivial |
| Clock dependence | yes (± 5 min window; recoverable via `serverTime`, §6.4) | no |
| Rotation | device generates new key, private key never leaves it | server mints, token must be transported |

**Recommendation: Ed25519 request signing** for every device that talks to the cloud (v1: the LC only). The extra cost
is small (one verify ≈ tens of µs), and it buys replay protection and provable batch integrity, which matter because
these requests create quality records. Per-device hashed tokens are documented as the fallback *only* for a future
device that cannot do Ed25519 (none planned); if ever used, they reuse the `appForKey` digest-compare pattern
(`bims-api/auth.ts:33-45`) and are scoped to that device.

## 6. Design

### 6.1 Identities

- **`lineId`** — `^line-[a-z0-9]+(?:-[a-z0-9]+)*$`, ≤ 40 chars, e.g. `line-arm-wax-1`. Assigned by an admin.
- **`deviceId`** — `^[a-z0-9][a-z0-9-]{0,31}$`, unique **within a line**, e.g. `lc`, `arm-1`, `ot2-b07`,
  `scanner-b07`, `tipcal-1`, `pico-st1`. `lc` is reserved for the line's controller.
  The scanner id follows the existing `ot2-<slot>-scanner` convention when it is the OT-2's gantry scanner
  (`scannerDeviceIdForRobot`, `src/lib/server/arm-wax-fill.ts:238-242`) → registered as `ot2-b07-scanner`.
- **Device key** — `_id` of the device record is `"<lineId>:<deviceId>"`; a device belongs to exactly one line at a time.
- **`keyId`** — nanoid (21 chars), globally unique; names one public key.

### 6.2 Models

New file `src/lib/server/line/models/line.ts`, collection `lines`:

```ts
{
  _id: String,                               // lineId
  name: { type: String, required: true },
  cellKind: { type: String, enum: ['arm-wax'], required: true },
  status: { type: String, enum: ['active', 'retired'], default: 'active' },
  resources: {                               // what this line may lease (LINE-03 checks job requests against it)
    ot2RobotId: String,                      // OpentronsRobot._id, must equal ArmWaxFillSettings.robotId at job start
    armId: String,                           // RobotArm._id when there is more than one arm (inferred; one today)
  },
  notes: String,
  createdBy: { _id: String, username: String },
  retiredAt: Date, retiredBy: { _id: String, username: String }
}  // timestamps; subdocs _id: false
```

New file `src/lib/server/line/models/line-device.ts`, collection `line_devices`:

```ts
const keySchema = new Schema({
  keyId: { type: String, required: true },
  alg: { type: String, enum: ['ed25519'], default: 'ed25519' },
  publicKey: { type: String, required: true },   // base64url, 32 raw bytes
  fingerprint: String,                           // first 16 hex of sha256(raw public key), shown in UI
  status: { type: String, enum: ['active', 'retiring', 'revoked'], required: true },
  createdAt: Date,
  createdVia: { type: String, enum: ['enrollment', 'rotation'] },
  retireAfter: Date,                             // retiring keys stop verifying after this
  revokedAt: Date, revokedBy: { _id: String, username: String }, revokeReason: String,
  lastUsedAt: Date
}, { _id: false });

const lineDeviceSchema = new Schema({
  _id: String,                                   // `${lineId}:${deviceId}`
  lineId: { type: String, required: true },
  deviceId: { type: String, required: true },
  kind: { type: String, required: true, enum: [
    'line-controller', 'arm-pi', 'ot2', 'station-pico', 'scanner', 'tip-calibrator', 'camera', 'other'
  ] },
  displayName: String,
  credential: { type: String, enum: ['ed25519', 'via-lc'], required: true },
  scopes: { type: [String], default: [] },       // §6.5; empty for via-lc
  keys: { type: [keySchema], default: [] },
  status: { type: String, enum: ['pending', 'active', 'suspended', 'revoked'], default: 'pending' },
  identity: {                                    // last reported (device.identity events, LINE-03; or enrollment)
    model: String, serial: String, hardwareRev: String,
    firmwareVersion: String, softwareVersion: String, hostname: String, reportedAt: Date
  },
  legacy: {                                      // link to today's records for the same physical device
    fleet: { type: String, enum: ['robot-arm', 'ot2', 'station', 'scanner', 'none'] },
    ref: String                                  // OpentronsRobot._id, CaptureStation._id, …
  },
  lastSeenAt: Date,                              // last authenticated request (ed25519) or event (via-lc)
  boundAt: Date, boundBy: { _id: String, username: String },
  createdBy: { _id: String, username: String },
  statusChangedAt: Date, statusChangedBy: { _id: String, username: String }, statusReason: String
}, { timestamps: true });
```

New file `src/lib/server/line/models/line-enrollment.ts`, collection `line_enrollments`:

```ts
{
  _id: String,               // sha256 hex of the enrollment code (the code itself is never stored)
  lineDeviceId: String,      // `${lineId}:${deviceId}`
  createdBy: { _id: String, username: String },
  createdAt: Date,
  expiresAt: Date,           // createdAt + LINE_ENROLL_TTL_MIN (default 30)
  usedAt: Date, usedKeyId: String
}
```

New file `src/lib/server/line/models/line-nonce.ts`, collection `line_nonces`: `{ _id: "<keyId>:<nonce>", expiresAt: Date }`.

### 6.3 Request signing — `LineSig v1`

Every signed request carries:

```
Authorization: LineSig v1 keyId=<keyId>,ts=<unix ms>,nonce=<base64url, 16 random bytes>,sig=<base64url, 64 bytes>
```

Canonical string (UTF-8, `\n`-joined, no trailing newline):

```
LINESIG-V1
<audience>                  e.g. "bims-production" (env LINE_SIG_AUDIENCE; previews use a different value)
<METHOD>                    uppercase
<path>                      URL pathname exactly as sent, e.g. /api/line/v1/events
<query>                     raw query string without '?', '' if none
<ts>                        same digits as the header
<nonce>                     same as the header
<sha256 hex of the raw body bytes>   (empty body → e3b0c442…b855)
```

`sig = Ed25519.sign(privateKey, canonical)`. The audience stops a request captured against a preview deployment from
being replayed against production (they may share a database — inferred, not verified).

Verification, `verifyLineRequest(request, { scope })` in `src/lib/server/line/device-auth.ts`:

1. `LINE_CONTROLLER_ENABLED !== 'true'` → `503 LINE_DISABLED`.
2. Parse the header; malformed → `401 AUTH_MALFORMED`.
3. `|ts − now| > LINE_SIG_MAX_SKEW_S` (default 300) → `401 CLOCK_SKEW` with `{ serverTime }` in the body (§6.4).
4. Read the body once as bytes (`await request.arrayBuffer()`, max size per route, §6.7); compute its SHA-256.
5. Load the device by `keys.keyId` (index §7). Missing, device not `active`, or key `revoked`, or key `retiring` with
   `retireAfter < now` → `401 KEY_INVALID` (one message for all, so a caller learns nothing about which).
6. `crypto.verify(null, canonical, publicKeyObject, sig)`; the public key object is built once per key from JWK
   `{ kty: 'OKP', crv: 'Ed25519', x: publicKey }` and cached with the device (§6.8). Bad → `401 SIGNATURE_INVALID`.
7. Insert `line_nonces { _id: keyId + ':' + nonce, expiresAt: now + 2 × skew }`; duplicate key → `401 REPLAY`.
8. Route scope not in `device.scopes` → `403 SCOPE_DENIED`.
9. Returns `{ lineId, deviceId, kind, keyId, scopes, body: Uint8Array }`. The route parses `body` itself (it cannot
   re-read the stream). Each route then checks that any `lineId` in the body equals the principal's
   (`403 LINE_MISMATCH`).
10. `lastSeenAt` / `keys.$.lastUsedAt` are updated at most once per 60 s per key (conditional update on
    `lastSeenAt < now − 60 s`), so polling does not write the device record every second.

Failures are logged with the error code and `keyId` only (never the header, body or signature), following
`guarded` in `src/lib/server/bims-api/http.ts:31-40`.

### 6.4 Clock skew recovery

A `401 CLOCK_SKEW` body is `{ code: 'CLOCK_SKEW', message, serverTime: '<ISO>' }`. The LC computes
`clockOffsetMs = localNow − serverTime` (half the round trip subtracted), signs subsequent requests with
`ts = localNow − clockOffsetMs`, and stamps events with the same `clockOffsetMs` (LINE-01 §6.8). Every successful
response from `/lease/renew` also carries `serverTime` (LINE-03), so the offset stays fresh without errors.

### 6.5 Scopes

Scopes are line-API capabilities, not BIMS permissions (PERM-05 rule 1). Vocabulary:

| Scope | Allows |
|---|---|
| `line.jobs.claim` | `POST /api/line/v1/jobs` |
| `line.lease.renew` | `POST /api/line/v1/lease/renew` |
| `line.events.write` | `POST /api/line/v1/events` |
| `line.commands.read` | `GET /api/line/v1/commands` |
| `line.status.read` | `GET /api/line/v1/status` |
| `line.blobs.write` | `PUT /api/line/v1/blobs/{jobId}/{name}` |
| `line.keys.rotate` | `POST /api/line/v1/devices/keys` (own device only) |

Default scopes by kind: `line-controller` → all seven. Every other kind → none (`via-lc`). An admin may grant a subset to
a future directly-connected device; the UI warns that no current device kind needs it.

### 6.6 Binding `deviceId` to `lineId`

- The authenticated principal fixes `lineId`. A request body (or any event in it) naming another `lineId` → the whole
  request is refused `403 LINE_MISMATCH` (nothing stored; this is a misconfigured or hostile client, not a late event).
- Each event's `deviceId` must resolve to `line_devices._id = lineId + ':' + deviceId` with `status` `active` or
  `suspended`-after-the-event (see below). Otherwise the event is **stored** and **quarantined** with an
  `unknown_device` conflict (LINE-01 §6.10) — never dropped, because it may be a real record from a device that was
  registered late.
- `deviceId: "lc"` must be the line's single active `line-controller` device (partial unique index, §7).
- Event types a device kind may produce are listed in the LINE-03 catalog; a mismatch is an `invalid_payload` conflict.
- Suspension/revocation and events: an event *produced* before the device was suspended (by `lineTime`/`seq` order
  relative to the suspension's recorded `ackSeq`) is applied normally; events with `seq` above the line's `ackSeq` at
  the moment of suspension are quarantined. BIMS records `suspendedAtAckSeq` in the audit row and on the device
  (`statusReason` + a numeric field `suspendedAtSeq`).

### 6.7 Body limits

| Route | Max body |
|---|---|
| `/events` | 1 MiB (≈ 500 events; LINE-03 caps the batch at 500) |
| `/blobs/{jobId}/{name}` | 4 MiB per request (Vercel request body limit is ~4.5 MB — inferred from platform docs; LINE-03 chunks larger blobs) |
| others | 64 KiB |

Over the limit → `413 BODY_TOO_LARGE` before hashing.

### 6.8 Caching

`device-auth.ts` keeps an in-memory map `keyId → { device, publicKeyObject, loadedAt }` per serverless instance with a
30 s TTL. Revocation therefore takes effect within 30 s on warm instances and immediately on cold ones. Admin actions
also bump `line_devices.updatedAt`; the cache entry is reloaded if older than the TTL. (No cross-instance invalidation
exists in BIMS today; 30 s is the stated bound, G4.)

### 6.9 Enrollment

1. Admin (gate `line:admin`, §6.12) registers the device in BIMS: line, `deviceId`, kind, display name, legacy link.
   For an `ed25519` device, BIMS mints an enrollment code `LE-` + 26 chars Crockford base32 (130 bits), stores
   `sha256(code)` in `line_enrollments`, shows the code **once**, and writes an AuditLog row without the code
   (pattern: `rotate-secret/+server.ts:52-64` keeps the secret out of the audit row).
2. On the LC: `line-controller enroll --bims <url> --code LE-…` (LINE-04) generates an Ed25519 key pair, writes the
   private key to `/var/lib/line-controller/keys/device.ed25519` (mode 0600, owner `line-controller`), and calls
   `POST /api/line/v1/devices/enroll` (unsigned; the code is the credential):
   ```json
   { "code": "LE-…", "publicKey": "<base64url 32 bytes>",
     "identity": { "model": "…", "serial": "…", "softwareVersion": "lc 0.1.0+abc1234", "hostname": "lc-1" } }
   ```
3. BIMS: `findOneAndUpdate({ _id: sha256(code), usedAt: { $exists: false }, expiresAt: { $gt: now } },
   { $set: { usedAt: now } })`; miss → `401 ENROLLMENT_INVALID` (one message for unknown/used/expired). Then on the
   device: push the key (`status: 'active'`, `createdVia: 'enrollment'`), `status: 'active'`, `credential: 'ed25519'`,
   default scopes, identity; AuditLog `line_devices / ENROLL` with key fingerprint.
4. Response:
   ```json
   { "lineId": "line-arm-wax-1", "deviceId": "lc", "keyId": "…", "scopes": ["line.jobs.claim", "…"],
     "audience": "bims-production", "serverTime": "2026-11-23T18:04:05.123Z" }
   ```
5. Enrollment is rate-limited to 10 requests/min per source IP and 30/min globally (LINE-03 limiter), because it is the
   only unsigned line route.

Re-enrolling an existing device (lost key, restored LC) requires a new code; the new key is added `active` and all
previous keys are `revoked` with reason `re-enrolled`.

### 6.10 Rotation

- **Device-initiated (normal):** the LC generates a new key pair and calls `POST /api/line/v1/devices/keys`
  (signed with the current key, scope `line.keys.rotate`) with `{ publicKey }`. BIMS adds the new key `active` and sets
  every other `active` key to `retiring` with `retireAfter = now + 24 h`. The LC switches to the new key after the
  response; the old key keeps verifying until `retireAfter` (covers in-flight retries). Response:
  `{ keyId, retiring: [{ keyId, retireAfter }] }`. At most one rotation per device per hour (`429 ROTATION_TOO_SOON`).
- **Schedule:** the LC rotates every 90 days (LINE-04). BIMS shows a warning on the device page when the newest active
  key is older than 100 days.
- **Admin-initiated:** revoke the key(s) and issue a new enrollment code (§6.9).

### 6.11 Revocation and suspension

| Action (BIMS, gate `line:admin`) | Effect |
|---|---|
| Revoke key | key `revoked` now; requests with it → `401 KEY_INVALID` within 30 s |
| Suspend device | all its keys stop verifying; `via-lc` device's later events quarantined (§6.6); reversible (Reactivate) |
| Revoke device | terminal; keys revoked; `deviceId` cannot be reused on that line (a new device needs a new id) |
| Unbind / move device | revoke on the old line, register a new record on the new line (history stays with the old record) |

Revocation never breaks a lease by itself; the device page offers "Break lease" (LINE-03) as a separate, explicit
action with its own confirmation and audit row. Every action writes an AuditLog row (`tableName: 'line_devices'`,
actions `ENROLL`, `ROTATE`, `REVOKE_KEY`, `SUSPEND`, `REACTIVATE`, `REVOKE`, `UPDATE`), attributed to the admin, or to
`device:<lineId>:<deviceId>` for device-initiated rotation (channel `device`, `MachineChannel` in
`src/lib/server/machine-actor.ts:31`).

### 6.12 Permissions for humans

- Reading line/device pages: BIMS membership (`bims`), per the PERM-00 target model.
- Device admin (register, enroll code, rotate, revoke, suspend) and lease break: new gate permission **`line:admin`**,
  added to `GATE_PERMISSIONS` in `src/lib/server/permissions-registry.ts:26-33` (`admin:full` covers it as the wildcard).
  Every server action calls `requirePermission(locals.user, 'line:admin')` (SECURITY.md).

### 6.13 How the existing auth helpers are reused (and not)

| Existing helper | Reuse |
|---|---|
| `requireAgentApiKey` / `isAgentApiKey` (`api-auth.ts`) | **Not accepted** on any `/api/line/v1/*` route. A line route that sees `x-api-key`/`x-agent-api-key` and no `LineSig` header answers `401 AUTH_MALFORMED` with message "Line routes require a device signature". Its timing-safe philosophy is kept: enrollment codes are looked up by hash, so no secret is ever compared in application code. |
| `verifyFleetKey` (`fleet-keys.ts`) | Not used. Line devices are not a fleet; there is no shared-key grace period (LINE-00 D-09). `fleetKeyStatus` is unchanged. |
| `requireStationAgentKey` + capture-station registration (`station-agent-key.ts`, `cv/stations/register`) | Reused as the **UX pattern** (register by admin → device receives its credential once → admin rotate → audit row without the secret), improved by never storing a usable secret (vs plaintext `jwtSecret`, `capture-station.ts:56-58`). The `STALE_THRESHOLD_MS` derived-status idea (`capture-station.ts:66-71`) is reused for the device page's online/offline badge (`lastSeenAt` older than 3 heartbeat intervals = offline). |
| `isArmPiKey` / tunnel `keyMatches` (`ROBOT_ARM_API_KEY`) | Unchanged for today's endpoints. For a loop with `driver = 'line-controller'`, nothing calls `/api/robot-arm/wax-fill/drive` (it already refuses non-`arm-pi` loops, `arm-loop-drive.ts:99`) and BIMS makes no calls to the Pi for that loop, so line jobs need neither the tunnel nor the shared key. |
| `appForKey` digest compare (`bims-api/auth.ts`) | The pattern for the token fallback (§5), if ever needed. |
| `ApiError` / `respond` / `guarded` (`bims-api/http.ts`) | Re-implemented in `src/lib/server/line/http.ts` with the line error body `{ code, message, … }` (LINE-03); not imported, to keep the two machine surfaces separate. |
| `hasApiKeyMaterial` (`route-policy.ts:64-73`) | Works unchanged because the signature travels in `Authorization`. A unit test pins this. |
| `MachineChannel 'device'` (`machine-actor.ts:31`) | Used for attribution of device-initiated rows. |

### 6.14 Migration of existing devices

No existing device changes how it authenticates to existing endpoints. Migration is registration plus, later, traffic
moving to the LC.

| Step | What | Who / how |
|---|---|---|
| M0 | Create `lines` row `line-arm-wax-1` (`cellKind: 'arm-wax'`, `resources.ot2RobotId` = the arm's OT-2) | BIMS admin page (LINE-10) or `scripts/line/register-line.ts --apply` (dry-run by default; run by a human, never by an agent against production) |
| M1 | Register `via-lc` devices with legacy links: `arm-1` (kind `arm-pi`, `legacy: { fleet: 'robot-arm', ref: <RobotArm id or 'default'> }`), `ot2-b07` (kind `ot2`, `legacy: { fleet: 'ot2', ref: <OpentronsRobot._id> }`), `ot2-b07-scanner` (kind `scanner`), `tipcal-1` (kind `tip-calibrator`), and the station Pico(s) when LINE-08 has them | same script / page |
| M2 | Register `lc` (kind `line-controller`, `ed25519`), mint enrollment code, enroll the LC | admin + LC CLI |
| M3 | Shadow: LC runs shadow jobs (LINE-04/10) signing with its key; the arm Pi keeps `ROBOT_ARM_API_KEY` for browser/arm-pi loops | — |
| M4 | Line loops in production: for `driver = 'line-controller'` loops, the arm Pi talks only to the LC (LAN); its own cloud uploads that are not loop steps (chute scans, ot2-commands, change log, tunnel heartbeat) continue with `ROBOT_ARM_API_KEY` unchanged | — |
| M5 (out of scope, recorded) | When no loop has used `driver = 'arm-pi'` for 30 days: separate PRD to retire `/api/robot-arm/wax-fill/drive`, the tunnel registration, and move remaining Pi uploads behind the LC as events | future |

## 7. Data model changes

| Collection | Model file | Indexes (declared on schema; create via `npx tsx --tsconfig tsconfig.json scripts/ensure-indexes.ts --apply`) |
|---|---|---|
| `lines` | `src/lib/server/line/models/line.ts` | `{ status: 1 }` |
| `line_devices` | `src/lib/server/line/models/line-device.ts` | `{ 'keys.keyId': 1 }` **unique**, partial `{ 'keys.keyId': { $type: 'string' } }`; `{ lineId: 1, status: 1 }`; `{ lineId: 1, kind: 1 }` **unique** partial `{ kind: 'line-controller', status: { $in: ['pending', 'active', 'suspended'] } }` (one controller per line); `{ 'legacy.fleet': 1, 'legacy.ref': 1 }` |
| `line_enrollments` | `src/lib/server/line/models/line-enrollment.ts` | `{ expiresAt: 1 }` TTL `expireAfterSeconds: 86400` (rows kept a day after expiry for diagnosis); `{ lineDeviceId: 1, createdAt: -1 }` |
| `line_nonces` | `src/lib/server/line/models/line-nonce.ts` | `{ expiresAt: 1 }` TTL `expireAfterSeconds: 0` |

All registered from `src/lib/server/line/models/index.ts` (created by LINE-01), which `scripts/ensure-indexes.ts`
imports. Until the TTL indexes exist, `line_nonces` grows; the nonce check still works (uniqueness is on `_id`), and
`device-auth.ts` runs an occasional sweep (`deleteMany({ expiresAt: { $lt: now } })` at most once per 10 min per
instance), the same stopgap as `bims-api/rate-limit.ts` (`:13-15`).

No change to any existing model.

## 8. Existing files touched

| File | Change |
|---|---|
| `src/lib/server/permissions-registry.ts` | add `'line:admin'` to `GATE_PERMISSIONS` (1 line) |
| `scripts/ensure-indexes.ts` | none beyond LINE-01's import line |

## 9. New files

- `src/lib/server/line/device-auth.ts` — `verifyLineRequest`, canonical string builder, cache, nonce insert, sweep.
- `src/lib/server/line/linesig.ts` — pure functions: `canonicalString`, `parseAuthorization`, `fingerprint` (no DB; shared by tests and the enrollment code).
- `src/lib/server/line/devices.ts` — `registerLine`, `registerDevice`, `mintEnrollmentCode`, `enroll`, `rotateKey`, `revokeKey`, `suspendDevice`, `reactivateDevice`, `revokeDevice`, `resolveEventDevice(lineId, deviceId)`.
- `src/lib/server/line/http.ts` — `LineApiError`, `respond`, `guarded` (shared with LINE-03).
- `src/lib/server/line/models/{line,line-device,line-enrollment,line-nonce}.ts`.
- `src/routes/api/line/v1/devices/enroll/+server.ts` — `POST`.
- `src/routes/api/line/v1/devices/keys/+server.ts` — `POST` (rotation).
- `scripts/line/register-line.ts` — dry-run-by-default registration of M0/M1 rows.
- `docs/line/test-vectors/linesig-v1.json` — fixed **test-only** key pair, canonical strings, expected signatures; consumed by vitest and by `line-controller/tests/test_linesig_vectors.py` (LINE-04) so both languages agree byte for byte.
- Admin UI routes are LINE-10's (`src/routes/line/devices/…`), calling `devices.ts`.

## 10. Feature flag behaviour

- `LINE_CONTROLLER_ENABLED !== 'true'`: `verifyLineRequest` and the enroll route return `503 { code: 'LINE_DISABLED' }`
  before reading the body; admin pages show "Line controller disabled". Registration data may exist while the flag is
  off (harmless).
- Env vars (all listed in REASSEMBLY.md): `LINE_SIG_AUDIENCE` (required when enabled; refuse to start verifying if
  unset → `503 LINE_MISCONFIGURED`), `LINE_SIG_MAX_SKEW_S` (default 300), `LINE_ENROLL_TTL_MIN` (default 30).

## 11. Test plan (vitest, unit config; models mocked)

| File | Cases |
|---|---|
| `src/lib/server/line/linesig.test.ts` | canonical string exact bytes for GET with/without query, POST with body, empty body hash; header parse (order-insensitive params, rejects missing/extra/duplicate params, rejects non-base64url); test vectors from `docs/line/test-vectors/linesig-v1.json` verify |
| `src/lib/server/line/device-auth.test.ts` | valid signature passes and returns body bytes; tampered body / path / query / method / audience → `SIGNATURE_INVALID`; ts ±301 s → `CLOCK_SKEW` with `serverTime`; same nonce twice → `REPLAY` (mock E11000); revoked key, suspended device, pending device, retiring key past `retireAfter` → `KEY_INVALID` (identical message); retiring key before `retireAfter` passes; missing scope → `SCOPE_DENIED`; flag off → `LINE_DISABLED`; audience unset → `LINE_MISCONFIGURED`; oversize → `BODY_TOO_LARGE`; cache honours 30 s TTL (fake timers); `lastSeenAt` written at most once per 60 s |
| `src/lib/server/line/devices.test.ts` | enrollment code format/entropy; only hash stored; audit row excludes the code; enroll with used/expired/unknown code → same `ENROLLMENT_INVALID`; re-enroll revokes old keys; rotation marks others `retiring` +24 h; second rotation within 1 h → `ROTATION_TOO_SOON`; one active controller per line (mock E11000 on partial unique); `resolveEventDevice` returns active/suspended/unknown correctly; suspension records `suspendedAtSeq` |
| `src/routes/api/line/v1/devices/enroll/server.test.ts` | route wiring: 503 when disabled; 400 on bad JSON/public key length; 201 body shape; rate limit 429 |
| `src/routes/api/line/v1/devices/keys/server.test.ts` | requires `line.keys.rotate`; returns new keyId and retiring list |
| `src/lib/server/line/route-policy-compat.test.ts` | `hasApiKeyMaterial` is true for a `LineSig` Authorization header (pins §4.2); a line route refuses `x-api-key` with the shared key |

Python side (LINE-04 owns): `line-controller/tests/test_linesig_vectors.py` signs the vector inputs and must produce the
vector signatures.

## 12. Hardware assumptions

Depends on HA-00a (UPS) only indirectly. Directly:

### Proposed HA entries

| Proposed ID | Assumption | Code that depends on it | Settled by |
|---|---|---|---|
| HA-02a | The LC host keeps wall-clock time across a power loss to within 5 min (RTC with battery, e.g. Pi 5 RTC battery, or a NUC CMOS clock) — or, if not, NTP sync completes before the first cloud request after boot | `eventTime` bounds (LINE-01 §6.8), `LINE_SIG_MAX_SKEW_S`; recoverable via `CLOCK_SKEW` but `lineTime` of events recorded before sync would be wrong | LINE-13: pull power for 1 h with uplink down, boot, compare clock to a reference |
| HA-02b | Line devices (arm Pi, OT-2, Picos, scanner) sit on a physically or VLAN-isolated segment with the LC; no guest/building Wi-Fi client can reach them | v1 trusts device→LC LAN traffic without per-request auth (LINE-04/05) | LINE-13 network survey |
| HA-02c | The LC host has a persistent, non-removable disk (not only a removable SD card) for `/var/lib/line-controller/keys` and the SQLite log | key loss ⇒ re-enrollment; log loss ⇒ lost records | LINE-13 / OQ-1 of LINE-00 |
| HA-02d | The LC host can generate 32 bytes of OS randomness at first boot without blocking (`getrandom`) | key generation at enrollment | LINE-13 (trivially true on Pi OS/Debian 12 — inferred) |

## 13. Rollout & fallback

1. Merge models, `device-auth.ts`, enroll/keys routes behind `LINE_CONTROLLER_ENABLED=false`.
2. Run `scripts/ensure-indexes.ts` report then `--apply` (new collections only).
3. Set `LINE_SIG_AUDIENCE` per environment (preview: `bims-preview`; production: `bims-production`).
4. Register line + devices (M0–M2) with the flag still off in production; enroll the LC against a preview deployment
   first (separate audience) to prove the flow.
5. Turn the flag on in production only when LINE-03 routes are ready for shadow mode.
6. Fallback: flag off → all line routes 503; existing devices are unaffected because none of their credentials changed.
   Compromised LC key: revoke key (≤ 30 s), break lease if a job is active (LINE-03), re-enroll.

## 14. Acceptance criteria

1. A request signed by an enrolled LC key reaches a line route with the correct `{ lineId, deviceId }`; the same request
   replayed is refused `REPLAY`; altered by one body byte is refused `SIGNATURE_INVALID`.
2. `AGENT_API_KEY`, `ROBOT_ARM_API_KEY`, `STATION_AGENT_KEY` and every fleet key are refused on every line route.
3. Revoking the key makes the next request after ≤ 30 s fail `KEY_INVALID`.
4. The BIMS database contains no value that, alone, lets a caller produce a valid line request (inspect: public keys,
   code hashes, nonces only).
5. An event batch whose events name a `deviceId` not registered to the line stores those events quarantined with
   `unknown_device` conflicts and applies the rest.
6. TypeScript and Python agree on all signature test vectors.
7. `npm run check` at or below baseline; all LINE-02 tests pass.

## 15. Proposed contract changes

- **PCC-02-1: two device-management endpoints added to Line API v1:** `POST /api/line/v1/devices/enroll` (unsigned,
  enrollment code) and `POST /api/line/v1/devices/keys` (signed, rotation). The charter's endpoint table (§3.2) lists
  only the six operational endpoints; enrollment and rotation need a cloud endpoint and cannot reuse those.
- **PCC-02-2: authentication scheme is part of the contract:** `Authorization: LineSig v1 keyId=…,ts=…,nonce=…,sig=…`
  over the canonical string in §6.3, with `audience`. The charter says only "auth via LINE-02".
- **PCC-02-3: `deviceId` format** `^[a-z0-9][a-z0-9-]{0,31}$`, unique per line, `lc` reserved; `lineId` format
  `^line-[a-z0-9]+(?:-[a-z0-9]+)*$`. The charter's examples (`line-arm-wax-1`, `arm-1`, `lc`) already conform.
- **PCC-02-4: `scripts/line/` as a new-code location** (charter rule 2) for `register-line.ts`. Same as PCC-03-9.
- **PCC-02-5: `docs/line/test-vectors/`** holds the cross-language signature vectors (within `docs/line/`, so no
  charter change; noted for REASSEMBLY.md).

## 16. Open questions

- **OQ-1** Store the LC private key in a TPM/secure element if the chosen host has one (NUC fTPM; Pi has none)? Adds
  complexity; v1 uses a 0600 file. Decide with LINE-00 OQ-1 (hardware).
- **OQ-2** Should `line:admin` be a new gate or should device admin reuse `admin:full` only? A new gate lets a line
  lead manage devices without full admin. Recommended: new gate.
- **OQ-3** Do preview deployments share the production database? If yes, the audience separation in §6.3 is
  essential; if no, it is still cheap. Verify (read-only) before enabling.
- **OQ-4** Should LAN device→LC traffic be signed too (each Pi/Pico with its own key)? Not needed while HA-02b holds;
  becomes needed if any device moves to Wi-Fi.
- **OQ-5** Key rotation every 90 days: acceptable to QA, or does the validation plan (LINE-12) prefer rotation only on
  events (compromise, hardware swap) to keep the validated configuration stable?
