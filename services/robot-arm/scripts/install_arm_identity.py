#!/usr/bin/env python3
"""
Give this arm Pi its identity and its own key for calls to BIMS
(ROBOT-ARM-SETS-DESIGN Step 5 + per-Pi keys, 2026-12-10). See PI_IDENTITY.md.

Copy src/server/arm_identity.py (and the updated barcode.py, bims_changes.py,
outbox.py, ot2_link.py) next to app.py first, then from the robot-arm project
root, with the SAME python the service runs:

    python3 scripts/install_arm_identity.py --check --device robot-arm-pi   # report only
    python3 scripts/install_arm_identity.py --device robot-arm-pi           # apply
    python3 scripts/install_arm_identity.py --print-public                  # the public key again
    python3 scripts/install_arm_identity.py --uninstall                     # take the .env lines out

What it does (idempotent):
  1. ~/robot-arm/.env gets, under a `# ARM-IDENTITY-1` line:
         ARM_DEVICE_ID=<--device>
         ARM_DEVICE_KEY_FILE=<key file>
     Backup: .env.bak-arm-identity (kept, never overwritten). A different
     ARM_DEVICE_ID already there is refused (--force after a human has read it).
  2. The key file (default ~/robot-arm/.arm_device_key) is created once, mode
     0600: a fresh Ed25519 private seed that never leaves this Pi. An existing
     key file is kept as it is (rotation: move it away, run again, re-register).
  3. Prints the PUBLIC key (not secret) and the BIMS command that writes it to
     this Pi's Robot Arm Set (scripts/arm-pi-device-key.ts).
  4. Reports which sender modules next to app.py already call arm_identity.

Nothing changes on the wire until the service restarts. With ARM_DEVICE_ID set
and the key file present, every call to BIMS carries x-arm-device and this
Pi's signature next to the shared x-api-key, which BIMS keeps accepting.

Then, with GET /sessions/active == {"active": null}: `sudo systemctl restart robot-arm`,
and for the tunnel: copy arm_identity.py into ~/arm-tunnel and `cd ~/arm-tunnel && sudo bash install.sh`.

Rollback, fastest first:
  * `python3 scripts/install_arm_identity.py --uninstall` + restart (no identity headers at all);
  * cp .env.bak-arm-identity .env + restart.
The key file is left in place by --uninstall; without ARM_DEVICE_ID it is not read.
"""

from __future__ import annotations

import base64
import importlib.util
import os
import re
import sys
from pathlib import Path

try:
    from bims_report import report_install  # scripts/bims_report.py: tells BIMS's Change Log about this install
except ImportError:  # run from a copy without bims_report.py
    def report_install(*_a, **_k) -> None:
        return None

ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "src" / "server"
MODULE = SERVER / "arm_identity.py"
ENV_FILE = ROOT / ".env"
DEFAULT_KEY = ROOT / ".arm_device_key"
SENDERS = ("barcode.py", "bims_changes.py", "outbox.py", "ot2_link.py")

ARGS = sys.argv[1:]
CHECK = "--check" in ARGS
FORCE = "--force" in ARGS
UNINSTALL = "--uninstall" in ARGS
PRINT_PUBLIC = "--print-public" in ARGS

MARK = "# ARM-IDENTITY-1"
NAMES = ("ARM_DEVICE_ID", "ARM_DEVICE_KEY_FILE")
DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")


def arg(name: str):
    if name in ARGS:
        i = ARGS.index(name)
        if i + 1 < len(ARGS):
            return ARGS[i + 1]
    return None


def load_module():
    spec = importlib.util.spec_from_file_location("arm_identity_install", MODULE)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def env_values(text: str) -> dict:
    out = {}
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        k = k.strip()
        if k.startswith("export "):
            k = k[7:].strip()
        out[k] = v.strip().strip("'\"")
    return out


def without_ours(text: str) -> str:
    keep = []
    for line in text.splitlines(keepends=True):
        name = line.split("=", 1)[0].strip()
        if name.startswith("export "):
            name = name[7:].strip()
        if MARK in line or ("=" in line and name in NAMES):
            continue
        keep.append(line)
    return "".join(keep)


def report_senders() -> None:
    for name in SENDERS:
        p = SERVER / name
        if not p.exists():
            print(f"  {name}: not installed (nothing to sign)")
        elif "arm_identity" in p.read_text(encoding="utf-8", errors="replace"):
            print(f"  {name}: calls arm_identity")
        else:
            print(f"  {name}: OLD copy, sends no identity; copy the repo's version next to app.py")


def main() -> int:
    if not MODULE.exists():
        print(f"arm_identity.py not found next to app.py ({SERVER}); copy it there first")
        return 2
    ai = load_module()
    text = ENV_FILE.read_bytes().decode("utf-8") if ENV_FILE.exists() else ""
    current = env_values(text)
    key_path = Path(arg("--key-file") or current.get("ARM_DEVICE_KEY_FILE") or DEFAULT_KEY).expanduser()

    if PRINT_PUBLIC:
        if not key_path.exists():
            print(f"no key file at {key_path}")
            return 2
        seed = ai.parse_seed(key_path.read_text(encoding="ascii"))
        print(f"public key: {ai.public_key_b64(seed)}")
        return 0

    if UNINSTALL:
        new = without_ours(text)
        if new == text:
            print("nothing to remove")
            return 0
        if CHECK:
            print("--check: would remove ARM_DEVICE_ID / ARM_DEVICE_KEY_FILE from .env; NOT written")
            return 1
        ENV_FILE.write_bytes(new.encode("utf-8"))
        print(f"removed the ARM-IDENTITY-1 lines from {ENV_FILE}; key file {key_path} left in place (unused now)")
        report_install("arm_identity", [], note="uninstalled")
        return 0

    device = arg("--device") or current.get("ARM_DEVICE_ID")
    if not device:
        print("--device <deviceId> is required (Set 1's Pi: robot-arm-pi; else the Set's armPi.deviceId)")
        return 2
    if not DEVICE_ID_RE.match(device):
        print(f"{device!r} is not a valid device id (letters, digits, . _ : -; up to 64)")
        return 2
    if current.get("ARM_DEVICE_ID") and current["ARM_DEVICE_ID"] != device and not FORCE:
        print(f"BLOCKED: .env already has ARM_DEVICE_ID={current['ARM_DEVICE_ID']}; --force to change it to {device}")
        return 2

    print(f"Ed25519 backend for {sys.executable}: {ai.BACKEND}")
    print("senders next to app.py:")
    report_senders()

    block = f"{MARK} (scripts/install_arm_identity.py)\nARM_DEVICE_ID={device}\nARM_DEVICE_KEY_FILE={key_path}\n"
    base = without_ours(text)
    new = base + ("" if not base or base.endswith("\n") else "\n") + block
    env_changed = new != text
    key_missing = not key_path.exists()

    if CHECK:
        print(f".env: {'would write' if env_changed else 'already has'} ARM_DEVICE_ID={device}, ARM_DEVICE_KEY_FILE={key_path}")
        print(f"key file: {'would create' if key_missing else 'present, kept'} {key_path}")
        return 1 if (env_changed or key_missing) else 0

    if key_missing:
        public = ai.write_new_key(key_path)
        print(f"created key file {key_path} (0600)")
    else:
        mode = key_path.stat().st_mode & 0o777
        if mode & 0o077:
            print(f"WARNING: {key_path} is readable by others (mode {oct(mode)}); chmod 600 it")
        public = ai.public_key_b64(ai.parse_seed(key_path.read_text(encoding="ascii")))
        print(f"key file {key_path} present, kept")

    if env_changed:
        backup = ENV_FILE.with_name(".env.bak-arm-identity")
        if ENV_FILE.exists() and not backup.exists():
            backup.write_bytes(text.encode("utf-8"))
            os.chmod(backup, 0o600)
            print(f"backup: {backup.name}")
        ENV_FILE.write_bytes(new.encode("utf-8"))
        print(f"wrote ARM_DEVICE_ID={device} and ARM_DEVICE_KEY_FILE to {ENV_FILE}")
    else:
        print(".env already up to date")

    print()
    print(f"public key ({ai.key_id_for(base64.b64decode(public))}): {public}")
    print("On the BIMS workstation, report then write it to this Pi's Robot Arm Set:")
    print(f"  npx tsx --tsconfig tsconfig.json scripts/arm-pi-device-key.ts --device {device} --public-key {public}")
    print(f"  npx tsx --tsconfig tsconfig.json scripts/arm-pi-device-key.ts --device {device} --public-key {public} --apply")
    print("Then, with no session active: sudo systemctl restart robot-arm (and re-run ~/arm-tunnel/install.sh)")
    report_install("arm_identity", [MODULE], note=f"device {device}")  # never .env: it holds keys
    return 0


if __name__ == "__main__":
    sys.exit(main())
