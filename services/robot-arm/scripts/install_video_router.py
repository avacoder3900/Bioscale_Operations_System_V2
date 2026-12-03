#!/usr/bin/env python3
"""
Install H.264 live video (2026-12-03) onto the robot-arm service on arm-pi:

  video.py    NEW: GET /cameras/{name}/video.h264?res=480p|720p|1080p&fps=N and
              GET /cameras/video/status (ffmpeg/libx264 found? open streams, fps, bitrate)
  cameras.py  _Frame keeps the raw YUYV frame after a JPEG conversion, and
              _Frame.raw_frame() hands it to the encoder

Needs ffmpeg with libx264 on the Pi (`ffmpeg -hide_banner -encoders | grep libx264`);
on Raspberry Pi OS: `sudo apt install -y ffmpeg`. The installer only reports it.

Usage, from the robot-arm project root on arm-pi, with video.py and cameras.py staged
(e.g. scp'd from the repo's services/robot-arm/src/server into ~/video-staging):

    python3 scripts/install_video_router.py --src ~/video-staging --check   # report only
    python3 scripts/install_video_router.py --src ~/video-staging           # apply
    sudo systemctl restart robot-arm        (only when GET /sessions/active is {"active": null})

Safety: cameras.py is replaced only when its md5 is the 2026-10-23 version this change was
written against (or this version: re-run). Anything else stops the install so a human can
diff first. Backups end in .bak-pre-video.

app.py edit (idempotent): `from . import video as pi_video` after the `from fastapi import`
statement, and at the end of the module
    app.include_router(pi_video.router, dependencies=[_fastapi.Depends(<view dep>)])
where <view dep> is the dependency the existing snapshot.jpg route uses (it accepts the
camera token in ?token=, x-api-key or the arm_view cookie). Refuses if it cannot find one:
the video route must never be open without the same access as snapshot.jpg.

Afterwards (KEY = ROBOT_ARM_API_KEY from .env):
    curl -s -H "x-api-key: $KEY" localhost:8000/cameras/video/status | python3 -m json.tool
        expect available true
    curl -s -m 5 -H "x-api-key: $KEY" "localhost:8000/cameras/external/video.h264?res=720p&fps=15" -o /tmp/v.h264; ls -l /tmp/v.h264
        expect a few hundred KB; `ffprobe /tmp/v.h264` shows h264 1280x720
"""

from __future__ import annotations

import argparse
import hashlib
import re
import shutil
import subprocess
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

# cameras.py as vendored in the repo since 2026-10-23 (install_vision_quality.py's version).
KNOWN_BEFORE = {"cameras.py": {"2feb7b36a43547851b62e33cba2a2430"}}
MODULES = ("video.py", "cameras.py")

IMPORT_LINE = "from . import video as pi_video\n"
FASTAPI_ALIAS = "import fastapi as _fastapi\n"
FASTAPI_IMPORT_RE = re.compile(r"^from fastapi import \([^)]*\)\n|^from fastapi import [^\n]*\n", re.M)
SNAPSHOT_ROUTE_RE = re.compile(r"""["']/cameras/\{name\}/snapshot\.jpg["']""")
DEPENDS_RE = re.compile(r"Depends\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)")


def md5(p: Path) -> str:
    return hashlib.md5(p.read_bytes()).hexdigest()


def view_dependency(app_src: str) -> str | None:
    """The Depends(...) the snapshot.jpg route uses, read from its decorator + signature."""
    m = SNAPSHOT_ROUTE_RE.search(app_src)
    if not m:
        return None
    # The decorator line, then the def up to its closing "):" (signature only).
    start = app_src.rfind("\n", 0, m.start()) + 1
    end = app_src.find("):", m.end())
    window = app_src[start : end if end != -1 else m.end() + 1500]
    deps = [d for d in DEPENDS_RE.findall(window) if d != "require_api_key"]
    return deps[0] if deps else None


def ffmpeg_report() -> None:
    path = shutil.which("ffmpeg")
    if not path:
        print("[ffmpeg] NOT installed: sudo apt install -y ffmpeg  (video.py answers 503 until then)")
        return
    try:
        enc = subprocess.run([path, "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"[ffmpeg] {path}: could not list encoders ({exc})")
        return
    print(f"[ffmpeg] {path}: libx264 {'present' if 'libx264' in enc else 'MISSING'}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="directory holding the new video.py and cameras.py")
    ap.add_argument("--check", action="store_true", help="report only")
    ap.add_argument("--force", action="store_true", help="replace cameras.py whose current md5 is unknown (after you diffed it)")
    a = ap.parse_args()
    src = Path(a.src).expanduser().resolve()

    missing = [m for m in MODULES if not (src / m).exists()]
    if missing:
        print(f"missing in {src}: {', '.join(missing)}")
        return 2
    if not APP.exists():
        print(f"app.py not found at {APP}")
        return 2

    plan: list[tuple[str, str]] = []
    blocked = False
    for m in MODULES:
        new, cur = src / m, SERVER / m
        if not cur.exists():
            plan.append((m, "new file"))
            continue
        h_cur, h_new = md5(cur), md5(new)
        if h_cur == h_new:
            plan.append((m, "already installed"))
        elif m == "video.py" or h_cur in KNOWN_BEFORE.get(m, set()):
            plan.append((m, "replace (known previous version)"))
        elif a.force:
            plan.append((m, f"replace (--force; current md5 {h_cur} unknown)"))
        else:
            plan.append((m, f"BLOCKED: current md5 {h_cur} is not a version this installer knows; diff it, then --force"))
            blocked = True
    for m, what in plan:
        print(f"[{m}] {what}")

    app_src = APP.read_text(encoding="utf-8")
    app_new = app_src
    if "import video as pi_video" in app_src:
        print("[app.py] import: already present")
    else:
        mm = FASTAPI_IMPORT_RE.search(app_new)
        if not mm:
            print("[app.py] import: `from fastapi import ...` not found; add by hand: " + IMPORT_LINE.strip())
            blocked = True
        else:
            line = IMPORT_LINE + ("" if "import fastapi as _fastapi" in app_new else FASTAPI_ALIAS)
            app_new = app_new[: mm.end()] + line + app_new[mm.end():]
            print("[app.py] import: will add")

    if "include_router(pi_video.router" in app_src:
        print("[app.py] include_router: already present")
    else:
        dep = view_dependency(app_src)
        if dep is None:
            print("[app.py] include_router: could not find the Depends(...) of the snapshot.jpg route;")
            print("          refusing to expose video without the same access. Include it by hand with that dependency.")
            blocked = True
        else:
            include = f"app.include_router(pi_video.router, dependencies=[_fastapi.Depends({dep})])\n"
            k = app_new.find("\nif __name__ ==")
            if k != -1:
                app_new = app_new[: k + 1] + include + "\n" + app_new[k + 1:]
            else:
                app_new = app_new.rstrip("\n") + "\n\n" + include
            print(f"[app.py] include_router: will add at end of module, guarded by {dep}")

    ffmpeg_report()

    if blocked:
        print("\nnot applied: resolve the BLOCKED/by-hand items above")
        return 1
    if a.check:
        print("\n--check: nothing written")
        return 0

    written: list[Path] = []
    for m, what in plan:
        if what.startswith("replace") or what == "new file":
            cur = SERVER / m
            if cur.exists():
                shutil.copy2(cur, cur.with_suffix(".py.bak-pre-video"))
            shutil.copy2(src / m, cur)
            written.append(cur)
            print(f"wrote {cur}")
    if app_new != app_src:
        APP.with_suffix(".py.bak-pre-video").write_text(app_src, encoding="utf-8", newline="\n")
        APP.write_text(app_new, encoding="utf-8", newline="\n")
        written.append(APP)
        print(f"wrote {APP} (backup app.py.bak-pre-video)")
    if written:
        report_install("video", written)
    print("\nNow: sudo systemctl restart robot-arm  (only with no arm session active)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
