#!/usr/bin/env python3
"""
Install src/server/outbox.py (2026-12-09): during a Step Program run the Pi
holds its BIMS messages on disk (~/.bims-arm/outbox) and sends them after the
run; GET /system/storage reports free disk and what is held.

Usage, from the robot-arm project root on arm-pi, with outbox.py and the new
barcode.py staged (e.g. scp'd from the repo's services/robot-arm/src/server into
~/outbox-staging):

    python3 scripts/install_outbox.py --src ~/outbox-staging --check   # report only
    python3 scripts/install_outbox.py --src ~/outbox-staging           # apply
    sudo systemctl restart robot-arm        (only when GET /sessions/active is {"active": null})

Needs step_run.py next to app.py (install_ot2_link_router.py's step); without it
nothing is ever held, so the install refuses.

Files:
  * outbox.py is copied (any earlier version of it is replaced).
  * barcode.py is replaced only when its md5 is the version this change was
    written against (or this version: re-run). Anything else stops the install
    so a human can diff first (--force after that). Backups end in .bak-pre-outbox.

app.py edits (idempotent): `from . import outbox as pi_outbox` after the
`from fastapi import` statement, and at the end of the module
    pi_outbox.require_api_key = require_api_key
    app.include_router(pi_outbox.router)
    <webhook hold line>
    pi_outbox.start_flusher()
The webhook hold line depends on app.py's shape:
  * LIVE arm-pi (2026-12-09): app.py's _forward_to_bims logger handler calls
    bims.send(run_id, record) on a BimsClient (src/server/bims_client.py) ->
        bims.send = pi_outbox.hold_bims_client(bims)
    bims_client.py is not edited; its md5 must be the 2026-12-09 copy (the held
    POST copies BimsClient._post's shape), and app.py's md5 must be the
    2026-12-09 copy or already carry this install. Anything else is BLOCKED
    until a human diffs it (then --force). Copies of both live files are in
    tests_local/fixtures/live_pi_2026-12-09/.
  * repo app.py: _emit_to_bims = pi_outbox.hold_webhooks(_emit_to_bims)
  * neither: the session webhook is NOT held; the installer says so.
Refuses if require_api_key does not exist.

Afterwards (KEY = ROBOT_ARM_API_KEY from .env):
    curl -s -H "x-api-key: $KEY" localhost:8000/system/storage
        expect {"free_bytes": ..., "held_bytes": 0, "held_entries": 0}
"""

from __future__ import annotations

import argparse
import hashlib
import re
import shutil
import sys
from pathlib import Path

try:
    from bims_report import report_install  # scripts/bims_report.py: tells BIMS's Change Log about this install
except ImportError:  # run from a copy without bims_report.py
    def report_install(*_a, **_k) -> None:
        return None

ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "src" / "server"
APP = SERVER / "app.py"

# barcode.py as in the repo before this change (5d40511a, 2026-11-16).
KNOWN_BEFORE = {"barcode.py": {"74ca4d259bac97bcdffc3da233a30cfb"}}
# The live arm-pi files read on 2026-12-09 (copies in tests_local/fixtures/live_pi_2026-12-09/).
KNOWN_LIVE_APP = {"23e0677b9cc6d0f0e165f1b5481f489a"}
# The live 2026-12-09 copy, and the repo's signed copy (src/server/bims_client.py, 2026-12-11):
# both make the same POST body; the signed one adds this Pi's identity headers.
KNOWN_BIMS_CLIENT = {"89c5e3673fe796f2a1b7c903e129df1f", "a3fe8725fca6954f3ac3db471b2033c2"}
GUARDED = ("barcode.py",)
OWN_FILES = ("outbox.py",)

IMPORT_LINE = "from . import outbox as pi_outbox\n"
INJECT_LINE = "pi_outbox.require_api_key = require_api_key\n"
INCLUDE_LINE = "app.include_router(pi_outbox.router)\n"
WRAP_LINE = "_emit_to_bims = pi_outbox.hold_webhooks(_emit_to_bims)\n"
LIVE_WRAP_LINE = "bims.send = pi_outbox.hold_bims_client(bims)\n"
LIVE_MARKERS = ("bims = BimsClient()", "def _forward_to_bims(", "bims.send(run_id, record)")
START_LINE = "pi_outbox.start_flusher()\n"
FASTAPI_IMPORT_RE = re.compile(r"^from fastapi import \([^)]*\)\n|^from fastapi import [^\n]*\n", re.M)


def md5(p: Path) -> str:
    return hashlib.md5(p.read_bytes()).hexdigest()


def backup_path(p: Path) -> Path:
    b = p.with_suffix(".py.bak-pre-outbox")
    n = 2
    while b.exists():
        b = p.with_suffix(f".py.bak-pre-outbox-{n}")
        n += 1
    return b


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="directory holding the new outbox.py and barcode.py")
    ap.add_argument("--check", action="store_true", help="report only")
    ap.add_argument("--force", action="store_true", help="replace barcode.py whose current md5 is unknown (after you diffed it)")
    a = ap.parse_args()
    src = Path(a.src).expanduser().resolve()

    missing = [m for m in OWN_FILES + GUARDED if not (src / m).exists()]
    if missing:
        print(f"missing in {src}: {', '.join(missing)}")
        return 2
    if not APP.exists():
        print(f"app.py not found at {APP}")
        return 2
    if not (SERVER / "step_run.py").exists():
        print("step_run.py not found next to app.py; install the OT-2 link (install_ot2_link_router.py) first")
        return 2

    plan: list[tuple[str, str]] = []
    blocked = False
    for m in OWN_FILES + GUARDED:
        cur, new = SERVER / m, src / m
        h_new = md5(new)
        if not cur.exists():
            plan.append((m, "add"))
            continue
        h_cur = md5(cur)
        if h_cur == h_new:
            plan.append((m, "= already this version"))
        elif m in OWN_FILES or h_cur in KNOWN_BEFORE.get(m, set()):
            plan.append((m, "replace"))
        elif a.force:
            plan.append((m, f"replace (--force; current md5 {h_cur} unknown)"))
        else:
            plan.append((m, f"BLOCKED: current md5 {h_cur} is not a version this installer knows; diff it, then --force"))
            blocked = True
    for m, what in plan:
        print(f"[{m}] {what}")

    app_src = APP.read_text(encoding="utf-8")
    original = app_src
    live = all(m in app_src for m in LIVE_MARKERS)
    if live:
        print("[app.py] live arm-pi shape: _forward_to_bims -> BimsClient.send")
        h_app = md5(APP)
        if h_app not in KNOWN_LIVE_APP and IMPORT_LINE not in app_src:
            if a.force:
                print(f"[app.py] md5 {h_app} unknown; going on (--force)")
            else:
                print(f"[app.py] BLOCKED: md5 {h_app} is not the 2026-12-09 live copy; diff it, then --force")
                blocked = True
        bc_path = SERVER / "bims_client.py"
        h_bc = md5(bc_path) if bc_path.exists() else "missing"
        if h_bc not in KNOWN_BIMS_CLIENT:
            if a.force and bc_path.exists():
                print(f"[bims_client.py] md5 {h_bc} unknown; going on (--force)")
            else:
                print(f"[bims_client.py] BLOCKED: md5 {h_bc} is not the 2026-12-09 copy the held POST copies; diff it, then --force")
                blocked = True
        else:
            print("[bims_client.py] = known version (not edited)")
    if "def require_api_key" not in app_src:
        print("app.py has no require_api_key; refusing to expose /system/storage unauthenticated")
        return 2
    if IMPORT_LINE not in app_src:
        mm = FASTAPI_IMPORT_RE.search(app_src)
        if not mm:
            print("could not find the `from fastapi import ...` statement in app.py")
            return 2
        app_src = app_src[: mm.end()] + IMPORT_LINE + app_src[mm.end():]
        print("[app.py] + import")
    has_emit = re.search(r"^def _emit_to_bims\(", app_src, re.M) is not None
    wrap = [LIVE_WRAP_LINE] if live else [WRAP_LINE] if has_emit else []
    tail = [INJECT_LINE, INCLUDE_LINE] + wrap + [START_LINE]
    add = [ln for ln in tail if ln not in app_src]
    if add:
        app_src = app_src.rstrip("\n") + "\n" + "".join(add)
        print(f"[app.py] + {len(add)} line(s) at the end of the module")
    if not wrap:
        print("[app.py] NOTE: neither BimsClient nor _emit_to_bims here, so session webhook events are NOT held; "
              "find where this Pi POSTs BIMS_WEBHOOK_URL before relying on it")

    if blocked:
        return 1
    changed_files = [m for m, what in plan if not what.startswith("=")]
    if not changed_files and app_src == original:
        print("nothing to do")
        return 0
    if a.check:
        print("--check: changes NOT written")
        return 1
    written: list[Path] = []
    for m in changed_files:
        cur = SERVER / m
        if cur.exists():
            b = backup_path(cur)
            shutil.copy2(cur, b)
            print(f"backup: {b.name}")
        shutil.copy2(src / m, cur)
        written.append(cur)
        print(f"wrote {cur}")
    if app_src != original:
        b = backup_path(APP)
        shutil.copy2(APP, b)
        print(f"backup: {b.name}")
        APP.write_text(app_src, encoding="utf-8")
        written.append(APP)
        print(f"wrote {APP}")
    report_install("outbox", written)
    return 0


if __name__ == "__main__":
    sys.exit(main())
