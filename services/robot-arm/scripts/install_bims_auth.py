#!/usr/bin/env python3
"""
Wire src/server/bims_auth.py (ARM-SIGN-1, 2026-12-10: BIMS signs every call
with its Ed25519 key; this Pi checks it with BIMS's public key) into the
robot-arm service's app.py on the Pi.

Copy bims_auth.py next to app.py first, then from the robot-arm project root,
with the SAME python the service runs (it reports which Ed25519 backend that
interpreter has):

    python3 scripts/install_bims_auth.py --check       # report only
    python3 scripts/install_bims_auth.py               # apply
    python3 scripts/install_bims_auth.py --uninstall   # take the two lines out again

Two idempotent edits to src/server/app.py, each carrying the marker
`# ARM-SIGN-1`:
  1. `from . import bims_auth as pi_bims_auth` after the `from fastapi import ...`
     statement.
  2. At the end of the module: `app.add_middleware(pi_bims_auth.BimsSignatureMiddleware)`.

`require_api_key` is NOT edited. The middleware hands a validly signed request
this Pi's own ROBOT_ARM_API_KEY as x-api-key, so it relies on require_api_key
reading the x-api-key header and comparing it to ROBOT_ARM_API_KEY from the
environment; the installer checks exactly that and refuses otherwise (--force
after a human has read it). Backup: app.py.bak-bims-auth (kept, never overwritten).

Config in ~/robot-arm/.env (the installer only reports which names are set):
    BIMS_SIGNING_PUBLIC_KEYS=<public key printed by BIMS's scripts/arm-signing-key.ts>
    BIMS_AUTH_MODE=either          # default; "signed" later; "off" disables it
Mode "either" keeps the shared x-api-key working, so nothing is cut off.

Then, with GET /sessions/active == {"active": null}: `sudo systemctl restart robot-arm`.

Rollback, fastest first:
  * BIMS_AUTH_MODE=off in .env + restart (the middleware passes everything through);
  * `python3 scripts/install_bims_auth.py --uninstall` + restart;
  * cp src/server/app.py.bak-bims-auth src/server/app.py + restart
    (only if nothing else was installed since: the backup predates those).
"""

from __future__ import annotations

import hashlib
import importlib.util
import re
import sys
from pathlib import Path

try:
    from bims_report import report_install  # scripts/bims_report.py: tells BIMS's Change Log about this install
except ImportError:  # run from a copy without bims_report.py
    def report_install(*_a, **_k) -> None:
        return None

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "src" / "server" / "app.py"
MODULE = APP.parent / "bims_auth.py"
ENV_FILE = ROOT / ".env"

CHECK = "--check" in sys.argv
FORCE = "--force" in sys.argv
UNINSTALL = "--uninstall" in sys.argv

MARK = "# ARM-SIGN-1"
IMPORT_LINE = f"from . import bims_auth as pi_bims_auth  {MARK}\n"
MIDDLEWARE_LINE = f"app.add_middleware(pi_bims_auth.BimsSignatureMiddleware)  {MARK}\n"

FASTAPI_IMPORT_RE = re.compile(r"^from fastapi import \([^)]*\)\n|^from fastapi import [^\n]*\n", re.M)
REQUIRE_KEY_RE = re.compile(r"^(async )?def require_api_key\(.*?(?=^\S)", re.M | re.S)


def md5(text: str) -> str:
    return hashlib.md5(text.encode("utf-8")).hexdigest()


def require_api_key_ok(src: str) -> str:
    """'' when require_api_key reads the x-api-key header and checks ROBOT_ARM_API_KEY; else why not."""
    m = REQUIRE_KEY_RE.search(src)
    if not m:
        return "no require_api_key in app.py"
    body = m.group(0)
    if "x-api-key" not in body and "x_api_key" not in body:
        return "require_api_key does not read the x-api-key header"
    if not re.search(r"""environ(\.get\(|\[)\s*["']ROBOT_ARM_API_KEY["']""", body):
        return "require_api_key does not read ROBOT_ARM_API_KEY from the environment"
    return ""


def report_backend_and_env() -> None:
    spec = importlib.util.spec_from_file_location("bims_auth_check", MODULE)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    note = "" if mod.BACKEND != "stdlib" else " (no cryptography/PyNaCl here: stdlib fallback, a few ms per signed call)"
    print(f"Ed25519 backend for {sys.executable}: {mod.BACKEND}{note}")
    names = set()
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text(encoding="utf-8", errors="replace").splitlines():
            name = line.split("=", 1)[0].strip()
            if name.startswith("BIMS_SIGNING_PUBLIC_KEYS") or name.startswith("BIMS_AUTH_"):
                names.add(name)
    for name in ("BIMS_SIGNING_PUBLIC_KEYS", "BIMS_AUTH_MODE"):
        print(f".env {name}: {'set' if name in names else 'not set'}")
    if "BIMS_SIGNING_PUBLIC_KEYS" not in names:
        print("  (without it the middleware verifies nothing and the Pi behaves as today)")


def main() -> int:
    if not APP.exists():
        print(f"app.py not found at {APP}")
        return 2
    src = APP.read_bytes().decode("utf-8")  # bytes: line endings kept as they are
    original = src
    print(f"app.py md5 before: {md5(src)}")

    if UNINSTALL:
        src = "".join(line for line in src.splitlines(keepends=True) if MARK not in line)
        if src == original:
            print("nothing to remove")
            return 0
        if CHECK:
            print("--check: would remove the ARM-SIGN-1 lines; NOT written")
            return 1
        APP.write_bytes(src.encode("utf-8"))
        print(f"removed the ARM-SIGN-1 lines; app.py md5 now {md5(src)}")
        report_install("bims_auth", [APP], note="uninstalled")
        return 0

    if not MODULE.exists():
        print(f"bims_auth.py not found next to app.py ({MODULE.parent}); copy it there first")
        return 2
    print(f"bims_auth.py md5: {hashlib.md5(MODULE.read_bytes()).hexdigest()}")
    report_backend_and_env()

    why = require_api_key_ok(src)
    if why and not FORCE:
        print(f"BLOCKED: {why}. The middleware relies on it; read app.py, then --force.")
        return 2
    if why:
        print(f"{why}; going on (--force)")

    if IMPORT_LINE not in src:
        m = FASTAPI_IMPORT_RE.search(src)
        if not m:
            print("could not find the `from fastapi import ...` statement in app.py")
            return 2
        src = src[: m.end()] + IMPORT_LINE + src[m.end():]
        print("+ import")
    else:
        print("= import present")

    if MIDDLEWARE_LINE not in src:
        src = src.rstrip("\n") + "\n" + MIDDLEWARE_LINE
        print("+ add_middleware (end of module)")
    else:
        print("= add_middleware present")

    if src == original:
        print("nothing to do")
        return 0
    if CHECK:
        print("--check: changes NOT written")
        return 1
    backup = APP.with_suffix(".py.bak-bims-auth")
    if not backup.exists():
        backup.write_bytes(original.encode("utf-8"))
        print(f"backup: {backup.name}")
    APP.write_bytes(src.encode("utf-8"))
    print(f"wrote {APP} (md5 now {md5(src)})")
    report_install("bims_auth", [APP, MODULE])
    return 0


if __name__ == "__main__":
    sys.exit(main())
