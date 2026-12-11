# Pi Identity And Per-Pi Keys

Each Robot Arm Set's Pi has its own Ed25519 key.
The private half stays on the Pi; BIMS keeps the public half on the Set row (`robot_arm_sets.armPi.publicKey`).
Every Pi call to BIMS carries `x-arm-device` and the Pi's signature, so BIMS knows which Pi is calling.
BIMS to Pi is unchanged: BIMS still signs with its own key (`bims_auth.py`).

| Piece | Where |
| --- | --- |
| Pi signer | `src/server/arm_identity.py` |
| Pi callers | `barcode.py`, `bims_changes.py` (also via `scripts/bims_report.py`), `bims_client.py`, `outbox.py`, `ot2_link.py`, `scripts/arm-tunnel/arm_tunnel.py` |
| Pi installer | `scripts/install_arm_identity.py` |
| BIMS verifier | `src/lib/server/arm-pi-auth.ts` (tunnel, changes, chute-scans, ot2-commands, webhook) |
| BIMS mode per Set | `scripts/arm-pi-auth-mode.ts` (`armPi.authMode`) |
| BIMS key writer | `scripts/arm-pi-device-key.ts` |

## What Changes For Set 1

Nothing until the steps below are run.
A Pi without `ARM_DEVICE_ID` sends exactly what it sends today.
BIMS keeps taking the shared `ROBOT_ARM_API_KEY`, and only as Set 1.

## Install On Set 1's Pi

1. Deploy BIMS with this change first.
2. On the Pi, compare the md5 of `barcode.py`, `bims_changes.py`, `outbox.py` and `ot2_link.py` next to `app.py` with the repo copies before this change; stop if they differ.
3. Copy `src/server/arm_identity.py` and those four files from the repo next to `app.py`, and `scripts/install_arm_identity.py` into `~/robot-arm/scripts/`.
4. From `~/robot-arm`, with the service's python: `python3 scripts/install_arm_identity.py --check --device robot-arm-pi`.
5. Then `python3 scripts/install_arm_identity.py --device robot-arm-pi`. It writes `ARM_DEVICE_ID` and `ARM_DEVICE_KEY_FILE` to `.env`, creates `~/robot-arm/.arm_device_key` (0600) and prints the public key.
6. On the BIMS workstation: `npx tsx --tsconfig tsconfig.json scripts/arm-pi-device-key.ts --device robot-arm-pi --public-key <key>` (report), then the same with `--apply`.
7. With `GET /sessions/active` = `{"active": null}`: `sudo systemctl restart robot-arm`.
8. Tunnel: copy `arm_tunnel.py`, `install.sh` and `arm_identity.py` into `~/arm-tunnel`, then `cd ~/arm-tunnel && sudo bash install.sh`.
9. Check: no `arm_identity:` lines in `journalctl -u robot-arm -u arm-tunnel`, and no `[arm-pi-auth] signature refused` lines in the BIMS logs.

## Every Pi Call Signed (2026-12-11)

| Call | Route | Sender |
| --- | --- | --- |
| Tunnel URL | `/api/robot-arm/tunnel` | `arm_tunnel.py` |
| Change Log rows | `/api/robot-arm/changes` | `bims_changes.py`, `scripts/bims_report.py`, `install_*.py` |
| Chute scans | `/api/robot-arm/chute-scans` | `barcode.py` |
| OT-2 commands | `/api/robot-arm/ot2-commands` | `ot2_link.py` |
| Session events | `/api/robot-arm/webhook` | `bims_client.py` |
| Held messages | webhook, chute-scans | `outbox.py` |

Install on Set 1's Pi, after BIMS with this change is deployed:

1. The identity install above comes first (`arm_identity.py` next to `app.py`); without it these files send exactly what they send today.
2. With `GET /sessions/active` = `{"active": null}`, back up each file below next to itself as `<name>.bak-pre-signed-only-20261211`.
3. Before copying, the md5s must be: `src/server/bims_client.py` `89c5e3673fe796f2a1b7c903e129df1f` (the 2026-12-09 copy), `scripts/bims_report.py` `eca6bcd6c74f4e30be40c139f475db39`, `scripts/install_outbox.py` `43f36e2bb6599a96d64111d2dc60df1f`; stop if one differs.
   After: `a3fe8725fca6954f3ac3db471b2033c2`, `9299cfd7a3c2f5cc3489c365baed1c56`, `15a574c12a991337ad073f23fd4bab6e`.
4. Copy `src/server/bims_client.py` and `scripts/bims_report.py` from the repo; `scripts/install_outbox.py` too if it is on the Pi.
5. `sudo systemctl restart robot-arm`.
6. Check: no `arm_identity:` lines in `journalctl -u robot-arm`, and no `[arm-pi-auth] signature refused` lines in the BIMS logs.

## Signed Only, Per Set

The mode lives on the Set row (`armPi.authMode`), so no Vercel setting is needed:

1. `npx tsx --tsconfig tsconfig.json scripts/arm-pi-auth-mode.ts --set 1 --mode signed` (report).
2. The same with `--apply`. BIMS takes it within 5 minutes.
3. Back: `--mode either --apply`.

In mode signed BIMS refuses the shared key and the agent key on every Pi route with 401 and `[arm-pi-auth] signature refused`.
The env `ARM_PI_AUTH_MODE`, when set, wins over the Set.

## A Second Set

1. Install the identity on Set 1's Pi first: once two Sets exist, a call with neither a signature nor `x-arm-device` is refused.
2. Create Set 2's row with its own `armPi.deviceId`.
3. On Set 2's Pi run the installer with that `--device`, then `arm-pi-device-key.ts --device <id> ... --apply` before its first call.
4. Set 2's Pi must sign: the shared key never counts as Set 2.

## Rollback

| Where | Step |
| --- | --- |
| Pi | `python3 scripts/install_arm_identity.py --uninstall`, then restart; the key file stays and is not read |
| Pi | Or `cp .env.bak-arm-identity .env`, then restart |
| BIMS | `scripts/arm-pi-auth-mode.ts --set 1 --mode either --apply`: any signature problem falls back to the shared key for Set 1 |
| Pi | `cp bims_client.py.bak-pre-signed-only-20261211 bims_client.py` (same for `bims_report.py`), then restart |

## Not Covered Yet

BIMS to Pi signatures do not name the target Pi, so one Pi would take a call captured on its way to another within 60 s.
Fixing it changes the BIMS signed text and needs a per-Set switch; not built.
