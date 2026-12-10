# Pi Identity And Per-Pi Keys

Each Robot Arm Set's Pi has its own Ed25519 key.
The private half stays on the Pi; BIMS keeps the public half on the Set row (`robot_arm_sets.armPi.publicKey`).
Every Pi call to BIMS carries `x-arm-device` and the Pi's signature, so BIMS knows which Pi is calling.
BIMS to Pi is unchanged: BIMS still signs with its own key (`bims_auth.py`).

| Piece | Where |
| --- | --- |
| Pi signer | `src/server/arm_identity.py` |
| Pi callers | `barcode.py`, `bims_changes.py`, `outbox.py`, `ot2_link.py`, `scripts/arm-tunnel/arm_tunnel.py` |
| Pi installer | `scripts/install_arm_identity.py` |
| BIMS verifier | `src/lib/server/arm-pi-auth.ts` |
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

## Later: Signed Only

Once every Pi signs, set `ARM_PI_AUTH_MODE=signed` in the BIMS environment.
BIMS then refuses the shared key on the Pi routes (tunnel, changes, chute scans, OT-2 commands).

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
| BIMS | `ARM_PI_AUTH_MODE` unset or `either`: any signature problem falls back to the shared key for Set 1 |

## Not Covered Yet

The session webhook (`bims_client.py` on the Pi, agent key) sends no identity; it needs an installer edit of that vendored file.
