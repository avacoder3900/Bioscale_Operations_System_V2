import math
import re
import string
import serial
import glob
from opentrons import protocol_api
from opentrons import types
import collections
import bisect
import time

# Wax_Filling_GEN7_ArmStage — ONE cartridge on the robot-arm's elevated stage.
#
# Variant of Wax_Filling_GEN7_Cartridge.py for the robot-arm wax fill line
# (BIMS /manufacturing/cart-mfg/robot-arm/wax-fill). There the arm sets a
# single cart on a raised single-cart platform — not on a 24-slot carriage —
# so there is no deck labware, no Particle id to read and no deck position.
# Instead BIMS sends the TAUGHT location of the cart's first wax hole as
# run-time parameters (arm_cart_x / arm_cart_y / arm_cart_z, deck frame, mm)
# and this protocol lays the cartridge's 12 wax holes out from it using the
# cartridge's own geometry (the same pitch the deck definitions carry).
#
# Everything about HOW a hole is filled — tip tracking, the per-tip calibrator
# probe, the aspirate height model, gate volumes, dispense depth, the mid-run
# tip swap — is carried over from the carriage protocol unchanged, so a cart
# filled here is filled the same way as one on a deck.
#
# TEACHING CONVENTION (the BIMS page enforces it): the cart location is TIP-
# NEUTRAL, exactly like the deck holes taught in the Deck Calibration Studio.
# The operator picks up a tip, probes it on the calibrator, jogs onto the rim
# of the first wax hole, and BIMS stores (live − that tip's probe adjust).
# Every fill then probes ITS tip and adds that adjust back — the same frame
# the carriage fill uses, so bims_native / use_tip_calibration behave the same.
#
# LIFT RULE (the robot-arm line only): the pipette goes ALL THE WAY UP — a
# Z-only home to the top of its travel — before EVERY move between stations:
# the tip rack, the calibrator, the wax tube, the trash and the cart on the
# stage, and between the cart's rows. The arm and its stage stand far above
# anything the motion planner knows about (it only sees the labware on the
# deck), so a planned arc or a direct move at any lower height can hit them.
# lift() does the home; every move after it is a PLANNED move (no
# force_direct), which the engine runs as XY at the current — top — height and
# then straight down at the target, never a diagonal. Only the hops between
# the holes of one row stay low (5 mm over the cart, inside its own footprint).
#
# ARM-WAX-LOOP-B (2026-10-29): ONE run serves a whole loop of carts. BIMS drives
# it cart by cart through /data/arm_loop.json (written by the bridge daemon) and
# the run pauses between carts with 'ARM PARKED <i>' — the tip idling IN the wax
# tube, holding the next cart's first batch so the wax stays warm — and at the
# scan position with 'ARM AT_SCAN <i>'. One tip, probed once, for the whole loop.
# The arm may move while the run is parked; never while it is at the calibrator
# or over the stage. See docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md §5.

metadata = {
    'author': 'Brevitest',
    'description': 'Robot-arm stage: fills the carts of one robot-arm loop at the taught arm_cart_x/y/z (no deck, no Particle id): ONE run, ONE tip, parked in the wax between carts (ARM-WAX-LOOP-B). Same fill recipe as Wax_Filling_GEN7_Cartridge v4.1; the pipette goes all the way up (Z-only home) before every move between stations.',
}

requirements = {"robotType": "OT-2", "apiLevel": "2.19"}

# ── Single-cart geometry ─────────────────────────────────────────────────────
# From gen4deck_gen7cartridge_001 (BIMS live definition, 2026-08-19): within
# one cartridge the four wax holes of a row (deck columns 2,4,6,8 = gates
# 4,3,2,1) sit 6.0mm apart along −x, and the three rows (deck rows X,W,V) sit
# 9.0mm apart along −y. The well names below are the ones cartridge 1 has on
# a full deck, so BIMS logs and the gate mapping read the same as a deck fill.
STAGE_COLS = ('2', '4', '6', '8')          # gate 4 → gate 1
STAGE_ROWS = ('X', 'W', 'V')               # row 1 → row 3
COL_PITCH_X = -6.0                         # mm per column step (gate 4 → gate 1)
ROW_PITCH_Y = -9.0                         # mm per row step (row 1 → row 3)
STAGE_WELL_NAMES = [r + c for r in STAGE_ROWS for c in STAGE_COLS]  # X2 X4 X6 X8 W2 … V8

# Column -> gate mapping (same as the carriage protocol's first carrier).
COLUMN_GATE = {'2': 'wax_gate4', '4': 'wax_gate3', '6': 'wax_gate2', '8': 'wax_gate1'}

# Stage row -> the channel checkbox that fills it (C, B, A; the carriage line's RTP names).
STAGE_ROW_CHANNEL = {'X': 'row_pattern_0', 'W': 'row_pattern_1', 'V': 'row_pattern_2'}


def channel_rows(params):
    """The stage rows this run fills, from the channel checkboxes, in fill
    order. Every box off means all three (a run that fills nothing is a mistake,
    not a choice — the carriage line reads it the same way)."""
    rows = [r for r in STAGE_ROWS if bool(getattr(params, STAGE_ROW_CHANNEL[r], True))]
    return rows or list(STAGE_ROWS)

# A taught coordinate below this is "never taught" (the RTP defaults are 0 and
# the deck's front-left corner is NOT where a cart is). Refused before any motion.
MIN_TAUGHT_MM = 1.0


# ── ARM-WAX-LOOP-B: one run per loop, driven by BIMS through an instruction file ──
# (docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md §5). The bridge daemon writes
# /data/arm_loop.json for BIMS; this protocol reads it after every pause. ONE tip
# serves the whole loop; between carts it idles IN the wax tube (keeps the wax in
# the tip warm) at the aspirate height, holding the next cart's first batch.
ARM_LOOP_FILE = '/data/arm_loop.json'
ARM_LOOP_ACTIONS = ('scan', 'fill', 'skip', 'end')
ARM_LOOP_POLL_S = 0.5
ARM_LOOP_WAIT_S = 60.0
# The arm Pi over the USB-B cable (2026-11-06): the Pi's eth1 carries a fixed
# link-local address, and its /ot2/loop/instruction long-poll hands this protocol
# the next instruction the moment BIMS sets it (one HTTPS hop for BIMS, ~2 ms for
# us), instead of the bridge daemon's queue job writing the file seconds later.
# The start record (always the file) may carry `arm_pi_urls` to override these.
# Every ARM marker is also announced to the Pi (POST /ot2/loop/announce, best
# effort, never blocking the run) so the arm knows the moment it may move.
# The file stays the fallback: no Pi, no cable -> the loop runs exactly as before.
ARM_PI_URLS = ('http://169.254.42.1:8000',)
ARM_LOOP_HTTP_WAIT_S = 5.0       # one long-poll on the Pi; the file is checked between polls
ARM_LOOP_HTTP_BACKOFF_S = 10.0   # a Pi URL that failed is left alone this long
ARM_LOOP_ANNOUNCE_TIMEOUT_S = 0.4
ARM_LOOP_PROBE_TIMEOUT_S = 1.0   # a TCP connect before each long-poll: an unplugged cable costs 1 s, not the poll's timeout
# Analysis / simulation: the robot's analysis has no instruction file and no taught
# cart, so the loop is walked once per cart on these stand-in points (well inside
# the deck; nothing real is at them) with synthesised scan → fill → … → end records.
SIM_CART = (200.0, 200.0, 80.0)
SIM_SCAN = (200.0, 200.0, 120.0)


def read_arm_loop_record(path=ARM_LOOP_FILE):
    """One read of the instruction file: its dict, or None when missing/unreadable."""
    import json
    try:
        with open(path, 'r') as f:
            data = json.load(f)
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def _http_json(method, url, body=None, timeout_s=5.0):
    """One HTTP exchange with the arm Pi: (status, dict-or-None). Raises on a
    connection failure (the caller backs that URL off)."""
    import json
    import urllib.error
    import urllib.request
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw = resp.read()
            status = resp.status
    except urllib.error.HTTPError as e:
        return e.code, None
    if status == 204 or not raw:
        return status, None
    try:
        parsed = json.loads(raw.decode('utf-8'))
    except Exception:
        return status, None
    return status, parsed if isinstance(parsed, dict) else None


def _tcp_reachable(url, timeout_s=ARM_LOOP_PROBE_TIMEOUT_S):
    """Can a TCP connection to the URL's host:port be opened within timeout_s?"""
    import socket
    from urllib.parse import urlsplit
    u = urlsplit(url)
    try:
        with socket.create_connection((u.hostname, u.port or 80), timeout=timeout_s):
            return True
    except Exception:
        return False


class ArmLoopInstructions:
    """BIMS → protocol instructions (contract §5.1).

    start(): the start record (action 'start', seq 0) must be in the file before
    any motion; it fixes the loop id and, when it names them, the arm Pi URLs.
    next(): after a resume, the first record with the SAME loop, seq > the last
    one consumed and a known action — from the arm Pi's long-poll over the cable
    (ARM_LOOP_HTTP_WAIT_S a call) and from the file (every ARM_LOOP_POLL_S when no
    Pi answers), for up to ARM_LOOP_WAIT_S; None when nothing fresh arrived (the
    caller pauses 'ARM NO_INSTRUCTION <i>' and asks again after the next resume).
    A stale or foreign record never acts. announce(): tells the Pi a marker was
    reached (best effort). simulate=True reads nothing: scan, fill per cart, end."""

    def __init__(self, path=ARM_LOOP_FILE, simulate=False, cartridges=1, sleep=None, clock=None, urls=None, http=None, probe=None):
        self.path = path
        self.simulate = bool(simulate)
        self.cartridges = max(1, int(cartridges))
        self._sleep = sleep or time.sleep
        self._clock = clock or time.time
        self._http = http or _http_json
        # The real probe only with the real HTTP; a test's fake HTTP answers for both.
        self._probe = probe or (_tcp_reachable if http is None else (lambda url: True))
        self.urls = list(urls) if urls is not None else list(ARM_PI_URLS)
        self._down_until = {}
        self.loop = None
        self.run_id = None
        self.seen_seq = 0
        self.served_by = None
        self._sim = []

    def start(self):
        if self.simulate:
            self.loop = 'sim'
            self.seen_seq = 0
            seq = 0
            for cart in range(1, self.cartridges + 1):
                for action in ('scan', 'fill'):
                    seq += 1
                    self._sim.append({'seq': seq, 'loop': 'sim', 'cart': cart, 'action': action, 'barcode': None})
            self._sim.append({'seq': seq + 1, 'loop': 'sim', 'cart': self.cartridges + 1, 'action': 'end', 'barcode': None})
            return {'seq': 0, 'loop': 'sim', 'action': 'start'}
        rec = read_arm_loop_record(self.path)
        if not rec or rec.get('action') != 'start' or not rec.get('loop'):
            raise RuntimeError('ARM LOOP: no start record in /data/arm_loop.json')
        self.loop = str(rec['loop'])
        self.run_id = rec.get('run_id') or None
        urls = rec.get('arm_pi_urls')
        if isinstance(urls, list) and urls and all(isinstance(u, str) and u.startswith('http') for u in urls):
            self.urls = [u.rstrip('/') for u in urls]
        self.seen_seq = 0
        return rec

    def is_fresh(self, rec):
        if not rec or self.loop is None or str(rec.get('loop')) != self.loop:
            return False
        try:
            seq = int(rec.get('seq'))
        except (TypeError, ValueError):
            return False
        return seq > self.seen_seq and rec.get('action') in ARM_LOOP_ACTIONS

    def _live_urls(self):
        now = self._clock()
        return [u for u in self.urls if self._down_until.get(u, 0) <= now]

    def _http_next(self, wait_s):
        """One long-poll on the first live Pi URL: the record, or None."""
        for url in self._live_urls():
            q = '?loop=%s&after=%d&wait_s=%.1f' % (self.loop, self.seen_seq, wait_s)
            try:
                if not self._probe(url):
                    raise OSError('unreachable')
                status, rec = self._http('GET', url + '/ot2/loop/instruction' + q, timeout_s=wait_s + 3.0)
            except Exception:
                self._down_until[url] = self._clock() + ARM_LOOP_HTTP_BACKOFF_S
                continue
            if status == 200 and rec:
                self.served_by = url
                return rec
            return None
        return None

    def announce(self, kind, cart=None):
        """Tell the Pi a marker was reached. Never raises, never waits long."""
        if self.simulate or not self.urls:
            return False
        body = {'loop': self.loop, 'kind': str(kind), 'cart': cart, 'run_id': self.run_id}
        for url in self._live_urls():
            try:
                status, _ = self._http('POST', url + '/ot2/loop/announce', body, timeout_s=ARM_LOOP_ANNOUNCE_TIMEOUT_S)
            except Exception:
                self._down_until[url] = self._clock() + ARM_LOOP_HTTP_BACKOFF_S
                continue
            return status < 300
        return False

    def next(self, timeout_s=ARM_LOOP_WAIT_S, poll_s=ARM_LOOP_POLL_S):
        if self.simulate:
            if self._sim:
                rec = self._sim.pop(0)
            else:
                rec = {'seq': self.seen_seq + 1, 'loop': 'sim', 'cart': 0, 'action': 'end', 'barcode': None}
            self.seen_seq = int(rec['seq'])
            return rec
        deadline = self._clock() + float(timeout_s)
        while True:
            waited_on_pi = False
            rec = None
            if self._live_urls():
                left = deadline - self._clock()
                rec = self._http_next(max(0.5, min(ARM_LOOP_HTTP_WAIT_S, left)))
                waited_on_pi = bool(self._live_urls())
            if not self.is_fresh(rec):
                rec = read_arm_loop_record(self.path)
                if self.is_fresh(rec):
                    self.served_by = 'file'
            if self.is_fresh(rec):
                self.seen_seq = int(rec['seq'])
                return rec
            if self._clock() >= deadline:
                return None
            if not waited_on_pi:
                self._sleep(poll_s)


def _resolve_lift(pipette):
    """Build lift(): a Z-only home of the pipette's mount, sent through the
    protocol engine — what InstrumentContext.home() does inside (opentrons 8.7,
    API 2.19: InstrumentCore.home), minus the plunger, which must not move with
    wax in the tip. The public API has no other way up: move_to(minimum_z_height=)
    needs the top height as a number the protocol cannot read, and the engine
    rejects a minimum above the pipette's reach.

    Resolved BEFORE any motion. If a future robot-server keeps the hook elsewhere
    the run refuses to start instead of travelling low over the arm."""
    import inspect
    try:
        from opentrons.protocol_engine import commands as pe_commands
        from opentrons.protocol_engine.types import MotorAxis
        execute = pipette._core._engine_client.execute_command
    except Exception as e:  # ImportError / AttributeError on another robot-server
        raise RuntimeError(
            'ARM STAGE: cannot reach the protocol engine for the Z-only home '
            f'({type(e).__name__}: {e}). This robot-server does not keep the hook where '
            'opentrons 8.7 does; refusing to run rather than travel low over the arm.'
        )
    axis = MotorAxis.RIGHT_Z if str(pipette.mount).lower() == 'right' else MotorAxis.LEFT_Z
    params = pe_commands.HomeParams(axes=[axis])
    try:
        n_args = len(inspect.signature(execute).parameters)
    except (TypeError, ValueError):
        n_args = 1

    def lift():
        """ALL THE WAY UP: home the mount's Z axis (top of travel). The next
        PLANNED move_to travels at this height and comes straight down."""
        if n_args >= 2:
            execute(params, [])  # newer clients: (params, command_annotations)
        else:
            execute(params)

    return lift


def stage_targets(x0, y0, z0, rotation_deg=0.0, offsets=None):
    """The 12 wax-hole rim points of ONE cartridge whose FIRST wax hole (row 1,
    gate 4 - deck well X2) has its rim at (x0, y0, z0), deck frame, mm.

    rotation_deg turns the cartridge about that first hole, counter-clockwise
    seen from above, for a stage that holds the cart in a different orientation
    from a carriage slot (0 = as on the carriage: gates run toward -x, rows
    toward -y; 180 = the cart turned end for end).

    offsets, when given, is a list of 12 (dx, dy, dz) per-hole corrections in
    fill order, added AFTER the rotation - what the Stage Calibration Studio
    teaches per hole, the way the Deck Calibration Studio moves one deck well.

    Returns [(well_name, x, y, z), ...] in fill order: row 1 gates 4->1, row 2,
    row 3 - the order the carriage protocol fills cartridge 1 in.

    Module-level and pure ON PURPOSE (no protocol context) so it can be unit
    tested and so analysis never has to execute the fill.
    """
    th = math.radians(float(rotation_deg or 0.0))
    c, s = math.cos(th), math.sin(th)
    out = []
    for ri in range(len(STAGE_ROWS)):
        for ci in range(len(STAGE_COLS)):
            i = ri * len(STAGE_COLS) + ci
            dx = ci * COL_PITCH_X
            dy = ri * ROW_PITCH_Y
            rx = dx * c - dy * s
            ry = dx * s + dy * c
            ox, oy, oz = (offsets[i] if offsets and i < len(offsets) else (0.0, 0.0, 0.0))
            out.append((STAGE_WELL_NAMES[i], x0 + rx + float(ox or 0.0), y0 + ry + float(oy or 0.0), z0 + float(oz or 0.0)))
    return out


# ── Skip Tip Calibration Error (Alejandro, 2026-12-09) ─────────────────────
# The probe makes every move it makes on a real tip, but the calibrator's
# switches are stood in for: they "click" at the shift the last REAL
# calibration tripped at, so the run takes the same path and time and fills
# with that calibration, with no tip and no NO TIP DETECTED pause. The same
# idea as the step runner's StandInSwitch (services/ot2-step-runner/probe.py).
LAST_TIP_ADJUST_FILE = '/data/last_tip_adjust_%s.json'      # this protocol's last real calibration
STEP_RUNNER_STATE_FILE = '/data/ot2-step-runner-robot.json'  # the step runner's (its probeAdjust)


def stand_in_trip(offset_axis, target_axis):
    """The probe's shift (0.1 mm steps, read after the step) at which the
    stood-in switch clicks, so that round(offset - shift, 1) == target. Kept to
    the shifts a sweep reads (0.2 .. 5.0). target None: the adjust nearest 0."""
    target = 0.0 if target_axis is None else float(target_axis)
    trip = round(float(offset_axis) - target, 1)
    return min(max(trip, 0.2), 5.0)


def last_real_tip_adjust(paths, read=None):
    """The newest real calibration {x, y} among `paths` (this protocol's file,
    the step runner's state), or None. Newest by the file's time."""
    import json as _j
    import os as _o
    best = None
    for path in paths:
        try:
            if read is not None:
                data, mtime = read(path)
            else:
                with open(path, 'r') as f:
                    data = _j.load(f)
                mtime = _o.path.getmtime(path)
            adj = data.get('probeAdjust') if 'probeAdjust' in data else data.get('adjust')
            if not isinstance(adj, dict):
                continue
            a = {'x': float(adj['x']), 'y': float(adj['y'])}
        except Exception:
            continue
        if best is None or mtime > best[0]:
            best = (mtime, a)
    return None if best is None else best[1]


def hole_offset_param(index1, axis):
    """RTP name of a hole's per-hole correction: hole_01_dx ... hole_12_dz."""
    return 'hole_%02d_%s' % (index1, axis)


def get_well_column(well_name):
    """'X10' -> '10' (same helper as the carriage protocol, module level here)."""
    i = 0
    while i < len(well_name) and not well_name[i].isdigit():
        i += 1
    return well_name[i:]


def get_well_row(well_name):
    """'X10' -> 'X'."""
    i = 0
    while i < len(well_name) and not well_name[i].isdigit():
        i += 1
    return well_name[:i]


def add_parameters(parameters: protocol_api.Parameters):
    parameters.add_bool(
        variable_name="wax",
        display_name="Wax",
        description="Determines whether Wax is dispensed.",
        default=True
    )

    # ── The cart on the arm's stage ───────────────────────────────────────────
    # BIMS sends the taught, TIP-NEUTRAL rim of the cart's first wax hole (row 1,
    # gate 4). Defaults are 0 = "not taught" and the run refuses to move on them.
    parameters.add_float(variable_name="arm_cart_x", display_name="Arm cart X (deck mm)",
        description="Taught X of the cart's first wax hole on the arm's stage. 0 = not taught (run refuses).",
        default=0.0, minimum=0.0, maximum=400.0, unit="mm")
    parameters.add_float(variable_name="arm_cart_y", display_name="Arm cart Y (deck mm)",
        description="Taught Y of the cart's first wax hole on the arm's stage. 0 = not taught (run refuses).",
        default=0.0, minimum=0.0, maximum=400.0, unit="mm")
    parameters.add_float(variable_name="arm_cart_z", display_name="Arm cart Z (deck mm)",
        description="Taught Z of the first wax hole's RIM (tip end). 0 = not taught (run refuses).",
        default=0.0, minimum=0.0, maximum=250.0, unit="mm")
    parameters.add_float(variable_name="arm_cart_rotation_deg", display_name="Cart rotation on the stage",
        description="CCW from above about the first hole. 90 = the arm's stage, gates to the front; 0 = carriage.",
        default=90.0, minimum=-360.0, maximum=360.0, unit="deg")

    # ── ARM-WAX-LOOP-B: one run serves a whole loop of carts ─────────────────
    parameters.add_int(variable_name="cartridges", display_name="Carts this run serves",
        description="How many carts this run serves (the BIMS loop's requested runs). One tip for all of them.",
        default=1, minimum=1, maximum=24)
    parameters.add_float(variable_name="arm_scan_x", display_name="Arm scan X (deck mm)",
        description="Taught X of the scan position over the stage. 0 = not taught (run refuses).",
        default=0.0, minimum=0.0, maximum=400.0, unit="mm")
    parameters.add_float(variable_name="arm_scan_y", display_name="Arm scan Y (deck mm)",
        description="Taught Y of the scan position over the stage. 0 = not taught (run refuses).",
        default=0.0, minimum=0.0, maximum=400.0, unit="mm")
    parameters.add_float(variable_name="arm_scan_z", display_name="Arm scan Z (deck mm)",
        description="Nozzle Z of the scan position, taught with NO tip. 0 = not taught (run refuses).",
        default=0.0, minimum=0.0, maximum=250.0, unit="mm")
    # ── Which channels (rows) to fill ────────────────────────────────────────
    # The carriage protocol's checkboxes, same names (row_pattern_0/1/2), one
    # row of four holes each. On the stage the cart has ONE taught orientation,
    # so channel C is always row X (the first row from the taught hole), B row
    # W, A row V. Unticked rows are skipped: fewer tube trips per cart.
    # Defaults (Alejandro, 2026-11-04): channel A only — C and B off.
    parameters.add_bool(variable_name="row_pattern_0", display_name="Channel C",
        description="Fill channel C (row X, the first row from the taught hole) on every cart.", default=False)
    parameters.add_bool(variable_name="row_pattern_1", display_name="Channel B",
        description="Fill channel B (row W, the middle row) on every cart.", default=False)
    parameters.add_bool(variable_name="row_pattern_2", display_name="Channel A",
        description="Fill channel A (row V, the last row from the taught hole) on every cart.", default=True)
    # No travel-height parameter: the pipette goes ALL THE WAY UP (Z-only home)
    # before every move between stations — see the LIFT RULE in the header.

    # ── Per-hole corrections (Stage Calibration Studio) ──────────────────────
    # The 12 holes are laid out rigidly from the first one; these let BIMS move
    # any single hole, the way the Deck Calibration Studio moves one deck well.
    # Deck mm, tip-neutral, added after the cart rotation. Defaults 0 = none.
    for i, name in enumerate(STAGE_WELL_NAMES, start=1):
        for axis in ('dx', 'dy', 'dz'):
            parameters.add_float(variable_name=hole_offset_param(i, axis), display_name="Hole %d (%s) %s" % (i, name, axis),
                description="Per-hole correction for %s in mm (Stage calibration), added after the cart rotation." % name,
                default=0.0, minimum=-5.0, maximum=5.0, unit="mm")

    # ------------------------------------------------------------------
    # Tip-calibration controls — identical to the carriage protocol. DEFAULT ON:
    # the cart location is taught tip-neutral, so it only lands when the fill
    # applies the same probe adjust.
    parameters.add_bool(
        variable_name="use_tip_calibration",
        display_name="USE TIP CALIBRATION",
        description="ON = shift X/Y by the calibrator probe adjust (the cart is taught tip-neutral). OFF = nominal.",
        default=True
    )
    parameters.add_bool(
        variable_name="skip_tip_cal_error",
        display_name="SKIP TIP CALIBRATION ERROR",
        description="ON = the probe moves as usual; its switches click at the last real calibration.",
        default=False
    )
    parameters.add_float(
        variable_name="max_tip_adjust",
        display_name="Max tip adjust (mm)",
        description="Reject a tip-calibration adjust larger than this in X or Y (retry once, then stop).",
        default=4.0,
        minimum=0.3,
        maximum=12.0,
        unit="mm",
    )

    # Tour the cart's 4 corner wax holes with the EXACT fill motion and pause at
    # each so the operator can confirm the tip is over the WAX hole before any
    # wax is dispensed.
    parameters.add_bool(
        variable_name="run_calibration_check",
        display_name="RUN CALIBRATION CHECK",
        description="Visit the cart's 4 corner wax holes with the real fill motion and pause at each before dispensing.",
        default=False
    )

    parameters.add_float(
        variable_name="min_tip_clearance",
        display_name="Min tip clearance (mm)",
        description="Tip never goes closer than this to the tube bottom when aspirating.",
        default=1.5,
        minimum=0.3,
        maximum=5.0,
        unit="mm",
    )

    parameters.add_bool(
        variable_name="tiprack_refilled",
        display_name="Tiprack Refilled",
        description="Set to True if you have refilled the tiprack. Resets tip tracking to position A1.",
        default=False
    )

    # BIMS tip cursor (2026-11-19). The tracker file below only counts THIS
    # protocol's pick-ups; the Deck Calibration Studio, the Stage page and every
    # Calibrate Tip also take tips off this rack, and the run then pressed into
    # empty positions (B07: file at B2, BIMS at A3). BIMS sends the next fresh tip
    # it knows of; the run starts at whichever of the two is further along.
    # -1 = not sent (older BIMS): the tracker file alone, as before.
    parameters.add_int(
        variable_name="bims_next_tip_index",
        display_name="BIMS next tip",
        description="Next fresh tip BIMS counts (0 = A1, column by column). -1 = the tracker only.",
        default=-1,
        minimum=-1,
        maximum=95
    )
    # Set by hand on the BIMS Run tab: start EXACTLY at bims_next_tip_index, even
    # behind the tracker (a part-used rack put back, a slot found empty).
    parameters.add_bool(
        variable_name="bims_tip_exact",
        display_name="BIMS next tip is exact",
        description="True = set by hand in BIMS: start there even behind the tracker.",
        default=False
    )

    parameters.add_float(variable_name="vol_gate4", display_name="Wax Gate 4 Volume",
        description="Dispense volume for Wax Gate 4 wells.", default=1.60, minimum=0.1, maximum=20.0, unit="uL")
    parameters.add_float(variable_name="vol_gate3", display_name="Wax Gate 3 Volume",
        description="Dispense volume for Wax Gate 3 wells.", default=1.60, minimum=0.1, maximum=20.0, unit="uL")
    parameters.add_float(variable_name="vol_gate2", display_name="Wax Gate 2 Volume",
        description="Dispense volume for Wax Gate 2 wells.", default=1.60, minimum=0.1, maximum=20.0, unit="uL")
    parameters.add_float(variable_name="vol_gate1", display_name="Wax Gate 1 Volume",
        description="Dispense volume for Wax Gate 1 wells.", default=1.60, minimum=0.1, maximum=20.0, unit="uL")

    # Backing volume held in the tip per trip; usable per trip = 20 - this. One
    # cartridge row is 4 wax wells, so a row fits in one trip while the four gate
    # volumes sum to no more than the usable figure (see the carriage protocol).
    parameters.add_float(
        variable_name="aspirate_remainder",
        display_name="Aspirate Remainder",
        description="Backing volume held in the tip per trip. Lower = more wells per aspiration.",
        default=11.5,
        minimum=0.0,
        maximum=18.0,
        unit="uL",
    )

    # How far BELOW the hole rim the tip stops to dispense (hole is 3.75mm deep).
    # Default -1.0 = HOVER 1.0mm ABOVE the rim. Capped at 2.5 (3.0 snapped tips).
    parameters.add_float(
        variable_name="dispense_depth",
        display_name="Wax dispense depth (mm)",
        description="How far below the hole rim the tip dispenses. Negative = hover above it.",
        default=-1.0,
        minimum=-2.0,
        maximum=2.5,
        unit="mm",
    )

    # BIMS-driven calibration RTPs (PRD 6) — same names as the carriage protocol
    # so BIMS's calibrationRtpValues injects them unchanged. offset_* only touch
    # the tube rack + tip rack here (there is no carriage labware to shift); the
    # taught cart point is NOT offset — it was taught in the robot's own frame.
    parameters.add_bool(
        variable_name="bims_native",
        display_name="BIMS-native offsets",
        description="Use the BIMS global offset (tube + tip racks) instead of the built-in per-robot table.",
        default=False,
    )
    parameters.add_float(variable_name="offset_x", display_name="BIMS offset X",
        description="Global deck offset X from BIMS (used when BIMS-native).",
        default=0.0, minimum=-50.0, maximum=50.0, unit="mm")
    parameters.add_float(variable_name="offset_y", display_name="BIMS offset Y",
        description="Global deck offset Y from BIMS (used when BIMS-native).",
        default=0.0, minimum=-50.0, maximum=50.0, unit="mm")
    parameters.add_float(variable_name="offset_z", display_name="BIMS offset Z",
        description="Global deck offset Z from BIMS (used when BIMS-native).",
        default=0.0, minimum=-50.0, maximum=50.0, unit="mm")
    parameters.add_float(variable_name="cal_x", display_name="Tip-calibrator X",
        description="Tip-calibrator approach X (deck frame).",
        default=125.181, minimum=0.0, maximum=400.0, unit="mm")
    parameters.add_float(variable_name="cal_y", display_name="Tip-calibrator Y",
        description="Tip-calibrator approach Y (deck frame).",
        default=173.247, minimum=0.0, maximum=400.0, unit="mm")
    parameters.add_float(variable_name="z_cal", display_name="Tip-calibrator Z",
        description="Tip-calibration probe Z (p20 wax tip).",
        default=34.491, minimum=0.0, maximum=200.0, unit="mm")
    # CALIB-5 (2026-11-06): per-robot rack offsets, taught in the Deck Calibration
    # Studio and injected by BIMS like the carriage fill's. Before this the stage
    # protocols declared none, so a taught tip rack offset never reached a stage
    # run (B07: Studio offset (0, 5, 4) mm, the 21:56 UTC run picked up at 0).
    parameters.add_float(variable_name="tiprack_offset_x", display_name="Tip rack offset X",
        description="Per-robot offset for the slot-11 tip rack (BIMS CALIB-5): added to the shared labware definition.",
        default=0.0, minimum=-10.0, maximum=10.0, unit="mm")
    parameters.add_float(variable_name="tiprack_offset_y", display_name="Tip rack offset Y",
        description="Per-robot offset for the slot-11 tip rack (BIMS CALIB-5): added to the shared labware definition.",
        default=0.0, minimum=-10.0, maximum=10.0, unit="mm")
    parameters.add_float(variable_name="tiprack_offset_z", display_name="Tip rack offset Z",
        description="Per-robot offset for the slot-11 tip rack (BIMS CALIB-5): added to the shared labware definition.",
        default=0.0, minimum=-10.0, maximum=10.0, unit="mm")
    parameters.add_float(variable_name="tuberack_offset_x", display_name="Tube rack offset X",
        description="Per-robot offset for the slot-10 tube rack (BIMS CALIB-5): added to the shared labware definition.",
        default=0.0, minimum=-10.0, maximum=10.0, unit="mm")
    parameters.add_float(variable_name="tuberack_offset_y", display_name="Tube rack offset Y",
        description="Per-robot offset for the slot-10 tube rack (BIMS CALIB-5): added to the shared labware definition.",
        default=0.0, minimum=-10.0, maximum=10.0, unit="mm")
    parameters.add_float(variable_name="tuberack_offset_z", display_name="Tube rack offset Z",
        description="Per-robot offset for the slot-10 tube rack (BIMS CALIB-5): added to the shared labware definition.",
        default=0.0, minimum=-10.0, maximum=10.0, unit="mm")

def run(protocol: protocol_api.ProtocolContext):
    import socket
    hostname = socket.gethostname()
    protocol.comment(f'HOSTNAME: {hostname}')

    # Dead fallback table — all zero on purpose (see the carriage protocol).
    ROBOT_OFFSETS = {
        'muddy-water':       { 'name': 'Left (B14)',   'x': 0.0, 'y': 0.0, 'z': 0.0 },
        'OT2CEP20210817R04': { 'name': 'Middle (R04)', 'x': 0.0, 'y': 0.0, 'z': 0.0 },
        'hidden-leaf':       { 'name': 'Right (B07)',  'x': 0.0, 'y': 0.0, 'z': 0.0 },
    }
    DEFAULT_OFFSETS = { 'name': 'Unknown', 'x': 0.0, 'y': 0.0, 'z': 0.0 }
    robot_offsets = ROBOT_OFFSETS.get(hostname, DEFAULT_OFFSETS)
    protocol.comment(f'Detected robot: {hostname} -> {robot_offsets["name"]}')

    bims_native = bool(protocol.params.bims_native)
    if bims_native:
        robot_offsets = { 'name': 'BIMS-native', 'x': protocol.params.offset_x,
                          'y': protocol.params.offset_y, 'z': protocol.params.offset_z }
        protocol.comment(f'BIMS-native offsets (tube + tip racks): '
                         f'x={robot_offsets["x"]}, y={robot_offsets["y"]}, z={robot_offsets["z"]}mm')
    z_offset = robot_offsets['z']

    offset = { 'x': 0, 'y': 0 }
    tuberack = protocol.load_labware('cosmas_and_damian_drybath_tuberack', 10)
    tiprack = protocol.load_labware('cosmasanddamian_96_tiprack_20ul', 11)
    pipette = protocol.load_instrument('p20_single_gen2', mount='right', tip_racks=[tiprack])

    # LIFT RULE: resolved before any motion; raises if the engine hook is missing.
    lift = _resolve_lift(pipette)

    if bims_native:
        # CALIB-5 (2026-11-06): each rack's own per-robot offset from the Deck
        # Calibration Studio, ON TOP of the global offset (0 on every BIMS run).
        tip_v = {k: float(robot_offsets[k]) + float(getattr(protocol.params, 'tiprack_offset_' + k)) for k in ('x', 'y', 'z')}
        tube_v = {k: float(robot_offsets[k]) + float(getattr(protocol.params, 'tuberack_offset_' + k)) for k in ('x', 'y', 'z')}
        tuberack.set_offset(x=tube_v['x'], y=tube_v['y'], z=tube_v['z'])
        tiprack.set_offset(x=tip_v['x'], y=tip_v['y'], z=tip_v['z'])
        protocol.comment(f'Rack offsets (CALIB-5): tip rack (slot 11) x={tip_v["x"]} y={tip_v["y"]} z={tip_v["z"]} mm')
        protocol.comment(f'Rack offsets (CALIB-5): tube rack (slot 10) x={tube_v["x"]} y={tube_v["y"]} z={tube_v["z"]} mm')

    # ── The taught cart ──────────────────────────────────────────────────────
    cart_x = float(protocol.params.arm_cart_x)
    cart_y = float(protocol.params.arm_cart_y)
    cart_z = float(protocol.params.arm_cart_z)
    cart_rot = float(protocol.params.arm_cart_rotation_deg)
    cart_taught = cart_x >= MIN_TAUGHT_MM and cart_y >= MIN_TAUGHT_MM and cart_z >= MIN_TAUGHT_MM
    if not cart_taught:
        protocol.comment('ARM STAGE: no cart location (arm_cart_x/y/z not set) - the run will refuse to move.')
        if not protocol.is_simulating():
            raise RuntimeError(
                'ARM STAGE: arm_cart_x/y/z are not set (0). Teach the cart location on the BIMS '
                'robot-arm wax-fill page; this protocol never guesses where the cart is.'
            )
    # ── The taught scan position (ARM-WAX-LOOP-B) ──────────────────────────
    scan_x = float(protocol.params.arm_scan_x)
    scan_y = float(protocol.params.arm_scan_y)
    scan_z = float(protocol.params.arm_scan_z)
    scan_taught = scan_x >= MIN_TAUGHT_MM and scan_y >= MIN_TAUGHT_MM and scan_z >= MIN_TAUGHT_MM
    if not scan_taught:
        protocol.comment('ARM LOOP: no scan position (arm_scan_x/y/z not set) - the run will refuse to move.')
        if not protocol.is_simulating():
            raise RuntimeError(
                'ARM LOOP: arm_scan_x/y/z are not set (0). Teach the scan position on the BIMS '
                'Stage calibration tab; this protocol never guesses where the scanner reads.'
            )
    if protocol.is_simulating():
        # Analysis walks the loop on stand-in points (SIM_CART / SIM_SCAN).
        if not cart_taught:
            cart_x, cart_y, cart_z = SIM_CART
        if not scan_taught:
            scan_x, scan_y, scan_z = SIM_SCAN
    cartridges = max(1, int(protocol.params.cartridges))
    hole_offsets = [
        tuple(float(getattr(protocol.params, hole_offset_param(i, axis))) for axis in ('dx', 'dy', 'dz'))
        for i in range(1, len(STAGE_WELL_NAMES) + 1)
    ]
    targets = stage_targets(cart_x, cart_y, cart_z, cart_rot, hole_offsets)
    fill_rows = channel_rows(protocol.params)
    if len(fill_rows) < len(STAGE_ROWS):
        skipped_rows = [r for r in STAGE_ROWS if r not in fill_rows]
        targets = [t for t in targets if get_well_row(t[0]) in fill_rows]
        protocol.comment(f'ARM STAGE: channels - filling rows {", ".join(fill_rows)} ({len(targets)} holes per cart); '
                         f'skipping {", ".join(skipped_rows)}.')
    protocol.comment(f'ARM STAGE: first wax hole at x={cart_x} y={cart_y} z={cart_z}, rotation {cart_rot} deg; '
                     f'{len(targets)} holes: ' + ', '.join(f'{n}({x:.2f},{y:.2f},{z:.2f})' for n, x, y, z in targets))
    corrected = [(STAGE_WELL_NAMES[i], o) for i, o in enumerate(hole_offsets) if any(abs(v) > 1e-9 for v in o)]
    if corrected:
        protocol.comment('ARM STAGE: per-hole corrections: ' + ', '.join(f'{n} ({o[0]:+.2f},{o[1]:+.2f},{o[2]:+.2f})' for n, o in corrected))

    # ── Persistent tip tracking (verbatim from the carriage protocol) ───────
    import json as _json
    import os as _os

    _tip_state_path = f'/data/tip_tracker_{hostname}.json'
    _all_tips = tiprack.wells()

    def load_tip_state():
        try:
            with open(_tip_state_path, 'r') as _f:
                _data = _json.load(_f)
            idx = int(_data.get('next_tip_index', 0))
            if idx < 0 or idx >= len(_all_tips):
                protocol.comment(f'TIP TRACKER: index {idx} out of range - resetting to 0')
                return 0
            return idx
        except FileNotFoundError:
            protocol.comment('TIP TRACKER: no state file found - starting from A1')
            return 0
        except Exception as _e:
            protocol.comment(f'TIP TRACKER: error reading state ({_e}) - resetting to 0')
            return 0

    def save_tip_state(index):
        try:
            with open(_tip_state_path, 'w') as _f:
                _json.dump({'next_tip_index': index, 'hostname': hostname}, _f)
        except Exception as _e:
            protocol.comment(f'TIP TRACKER: warning - could not save state: {_e}')

    if not protocol.is_simulating():
        if protocol.params.tiprack_refilled:
            _tip_index = 0
            save_tip_state(0)
            protocol.comment('TIP TRACKER: tiprack marked as refilled - reset to A1')
        else:
            _tip_index = load_tip_state()
            _bims_tip = int(protocol.params.bims_next_tip_index)
            if 0 <= _bims_tip < len(_all_tips) and bool(protocol.params.bims_tip_exact):
                protocol.comment(f'TIP TRACKER: next tip set by hand in BIMS - {_all_tips[_bims_tip].well_name} '
                                 f'(index {_bims_tip}; the tracker said {_tip_index})')
                _tip_index = _bims_tip
                save_tip_state(_tip_index)
            elif 0 <= _bims_tip < len(_all_tips) and _bims_tip > _tip_index:
                protocol.comment(f'TIP TRACKER: BIMS counts tips through {_all_tips[_bims_tip - 1].well_name} as used '
                                 f'(Studio / Calibrate Tip pick-ups) - skipping from index {_tip_index} to {_bims_tip}')
                _tip_index = _bims_tip
                save_tip_state(_tip_index)
        _tip_well = _all_tips[_tip_index]
        pipette.starting_tip = _tip_well
        protocol.comment(f'TIP TRACKER: starting from tip {_tip_well.well_name} (index {_tip_index})')
    else:
        _tip_index = 0

    # ── Calibrator serial helpers (verbatim) ─────────────────────────────────
    def serial_read_with_retry(ser, max_retries=3, timeout=0.5):
        for attempt in range(max_retries):
            try:
                original_timeout = ser.timeout
                ser.timeout = timeout
                data = ser.readline()
                ser.timeout = original_timeout
                if data:
                    return data
            except serial.SerialException as e:
                protocol.comment(f'Serial read attempt {attempt + 1} failed: {str(e)}')
                if attempt == max_retries - 1:
                    raise
                time.sleep(0.1)
        raise serial.SerialException(f'Failed to read from serial port after {max_retries} attempts')

    def serial_write_with_retry(ser, data, max_retries=3):
        for attempt in range(max_retries):
            try:
                ser.write(data)
                ser.flush()
                return
            except serial.SerialException as e:
                protocol.comment(f'Serial write attempt {attempt + 1} failed: {str(e)}')
                if attempt == max_retries - 1:
                    raise
                time.sleep(0.1)

    ser = None

    # The calibrator's serial port, remembered across runs so the probe below
    # asks the right port first instead of every /dev/ttyACM* in turn (each
    # wrong port costs an open, a settle and a read timeout). The scanner and
    # the calibrator both enumerate as ttyACM, and which gets which number can
    # change after a reboot or a re-plug — so the cache is only an ordering
    # hint; every port is still tried when the remembered one does not answer.
    _cal_port_cache = f'/data/calibrator_port_{hostname}.json'

    def _remembered_calibrator_port():
        try:
            with open(_cal_port_cache, 'r') as _f:
                _p = _json.load(_f).get('port')
            return _p if isinstance(_p, str) and _p.startswith('/dev/tty') else None
        except Exception:
            return None

    def _remember_calibrator_port(port):
        if protocol.is_simulating():
            return
        try:
            with open(_cal_port_cache, 'w') as _f:
                _json.dump({'port': port, 'savedAt': time.time()}, _f)
        except Exception as _e:
            protocol.comment(f'Calibrator port cache: could not save ({_e})')

    def _probe_for_calibrator():
        ports = sorted(glob.glob('/dev/ttyACM*'))
        remembered = _remembered_calibrator_port()
        if remembered in ports:
            ports.remove(remembered)
            ports.insert(0, remembered)
        for port in ports:
            _s = None
            try:
                _s = serial.Serial(port=port, baudrate=115200, timeout=0.5)
                time.sleep(0.3)
                _s.reset_input_buffer()
                _s.write(b'C')
                _s.flush()
                reply = _s.readline()
                if reply and b':' in reply:
                    protocol.comment(f'Calibrator found on {port}: {reply!r}')
                    if port != remembered:
                        _remember_calibrator_port(port)
                    return _s
                _s.close()
            except Exception as _e:
                protocol.comment(f'Calibrator probe on {port} failed: {_e}')
                try:
                    if _s:
                        _s.close()
                except Exception:
                    pass
        return None

    def _find_calibrator(wait_s=25):
        deadline = time.time() + wait_s
        while True:
            _s = _probe_for_calibrator()
            if _s:
                return _s
            if time.time() >= deadline:
                return None
            time.sleep(1.5)

    if protocol.is_simulating():
        # Analysis: no serial at all. The baseline read and the X/Y probe are
        # skipped (adjust 0, 0); the loop is walked on the stand-in points.
        ser = None
    else:
        ser = _find_calibrator()
        while not ser or not ser.is_open:
            protocol.pause(
                'Tip calibrator missing - could not read offset calibration. '
                'Check the calibrator USB connection, then click Resume to retry '
                '(or Cancel/Stop to end the run).'
            )
            ser = _find_calibrator(wait_s=8)

    try:
        if protocol.is_simulating():
            protocol.comment('ARM LOOP: analysis - no calibrator serial, baseline x=0.0, y=0.0.')
        elif not protocol.params.use_tip_calibration:
            protocol.comment('Tip calibration disabled - skipping offset baseline read (x=0.0, y=0.0).')
        else:
            try:
                serial_write_with_retry(ser, b'C')
                offset_data_raw = serial_read_with_retry(ser)
                import re as _re_cal
                _m = _re_cal.search(rb'(-?\d+(?:\.\d+)?)\s*:\s*(-?\d+(?:\.\d+)?)', offset_data_raw or b'')
                if _m:
                    offset['x'] = float(_m.group(1))
                    offset['y'] = float(_m.group(2))
                    protocol.comment(f'Offset calibration: x={offset["x"]}, y={offset["y"]}')
                else:
                    raise ValueError(f'Invalid offset data format: {offset_data_raw!r}')
            except Exception as e:
                protocol.pause(
                    f'Could not read offset calibration ({str(e)}). '
                    f'Click Resume to START THE RUN ANYWAY (zero baseline; per-tip '
                    f'calibration still runs), or Cancel/Stop to end.'
                )
                offset['x'] = 0.0
                offset['y'] = 0.0
                protocol.comment('Continuing without serial offset baseline - using x=0.0, y=0.0.')

        # NO particle-id read: the stage is not a carriage. The cart's position
        # came in as arm_cart_x/y/z above.

        # ── Mid-run tip swap request (verbatim) ──────────────────────────────
        _TIP_SWAP_REQ = '/data/ot2-bridge/tip-swap-request.json'

        def take_tip_swap_request():
            if protocol.is_simulating():
                return None
            try:
                if not _os.path.exists(_TIP_SWAP_REQ):
                    return None
                mode = 'rack'
                try:
                    with open(_TIP_SWAP_REQ, 'r') as _f:
                        mode = str((_json.load(_f) or {}).get('mode') or 'rack')
                except Exception:
                    pass
                try:
                    _os.remove(_TIP_SWAP_REQ)
                except Exception:
                    pass
                return 'hand' if mode == 'hand' else 'rack'
            except Exception:
                return None

        take_tip_swap_request()

        def P(x, y, z):
            """Absolute deck point as a Location (no labware: the stage is not labware)."""
            return types.Location(types.Point(x=x, y=y, z=z), None)

        def pick_up_and_calibrate_tip(pick_up=True, announce=None):
            """Verbatim from the carriage protocol (Locations carry no labware)."""
            nonlocal _tip_index
            cal_x = protocol.params.cal_x
            cal_y = protocol.params.cal_y
            z_cal = protocol.params.z_cal

            if pick_up and pipette.has_tip:
                lift()
                pipette.drop_tip()

            if pick_up and not protocol.is_simulating() and _tip_index >= len(_all_tips):
                protocol.pause('TIP TRACKER: tiprack exhausted - refill rack, enable "Tiprack Refilled" on next run, then click Resume to continue with current run from A1')
                _tip_index = 0
                pipette.starting_tip = _all_tips[0]
                save_tip_state(0)

            if pick_up:
                lift()
                pipette.pick_up_tip()
                if not protocol.is_simulating():
                    _tip_index += 1
                    save_tip_state(_tip_index)
                    if _tip_index < len(_all_tips):
                        protocol.comment(f'TIP TRACKER: consumed tip {_all_tips[_tip_index - 1].well_name} - next tip will be {_all_tips[_tip_index].well_name} (index {_tip_index})')
                    else:
                        protocol.comment(f'TIP TRACKER: consumed tip {_all_tips[_tip_index - 1].well_name} - rack now empty')

            if not protocol.params.use_tip_calibration:
                protocol.comment('Per-tip calibration DISABLED - nominal wax hole position, no X/Y probe.')
                return { 'x': 0.0, 'y': 0.0 }
            if protocol.is_simulating():
                protocol.comment('ARM LOOP: analysis - no serial, no X/Y probe (adjust 0, 0).')
                return { 'x': 0.0, 'y': 0.0 }

            max_adjust = float(protocol.params.max_tip_adjust)

            # Skip Tip Calibration Error: where the stood-in switches click (None = real switches).
            stand_in = None
            if getattr(protocol.params, 'skip_tip_cal_error', False):
                last = last_real_tip_adjust([LAST_TIP_ADJUST_FILE % hostname, STEP_RUNNER_STATE_FILE])
                stand_in = {'x': stand_in_trip(offset['x'], last['x'] if last else None),
                            'y': stand_in_trip(offset['y'], last['y'] if last else None)}
                protocol.comment('Skip Tip Calibration Error: switches stood in at ' + (
                    f'last calibration x={last["x"]}, y={last["y"]}' if last else 'adjust nearest 0 (no earlier calibration)'))

            def _switch(axis, shift):
                """The limit switch, read after a step: the calibrator's, or the stand-in's."""
                if stand_in is not None:
                    return round(shift, 1) >= stand_in['x' if axis == b'X' else 'y'] - 1e-9
                original_timeout = ser.timeout
                ser.timeout = 0.01
                try:
                    return ser.read(1) == axis
                finally:
                    ser.timeout = original_timeout

            def _arm_switch(axis):
                if stand_in is None:
                    serial_write_with_retry(ser, axis)

            def _probe_once():
                lift()  # from the tip rack / the hover / the cart: XY at the top, then down onto the calibrator
                pipette.move_to(P(cal_x, cal_y, z_cal), speed=None)

                x_pos = cal_x - 0.6
                y_pos = cal_y - 6.5
                pipette.move_to(P(x_pos, y_pos, z_cal), force_direct=True, speed=20)
                limit_reached = False
                shift = 0.1
                try:
                    _arm_switch(b'X')
                except Exception as e:
                    protocol.comment(f'Error writing to serial during X calibration: {str(e)}')
                    return { 'x': 0.0, 'y': 0.0 }, False, 'serial write failed (X)'

                while (not limit_reached):
                    pipette.move_to(P(x_pos - shift, y_pos, z_cal), force_direct=True, speed=5)
                    shift += 0.1
                    if (shift > 5):
                        break
                    limit_reached = _switch(b'X', shift)
                x_ok = limit_reached
                xOffset = round(offset['x'] - shift, 1)

                yOffset = 0.0
                y_ok = False
                if x_ok:
                    x_pos = cal_x + 8.829
                    y_pos = cal_y - 7.5
                    pipette.move_to(P(x_pos, y_pos, z_cal), force_direct=True, speed=20)
                    limit_reached = False
                    shift = 0.1
                    try:
                        _arm_switch(b'Y')
                    except Exception as e:
                        protocol.comment(f'Error writing to serial during Y calibration: {str(e)}')
                        return { 'x': xOffset, 'y': 0.0 }, False, 'serial write failed (Y)'

                    while (not limit_reached):
                        pipette.move_to(P(x_pos, y_pos - shift, z_cal), force_direct=True, speed=5)
                        shift += 0.1
                        if (shift > 5):
                            break
                        limit_reached = _switch(b'Y', shift)
                    y_ok = limit_reached
                    yOffset = round(offset['y'] - shift, 1)

                pipette.move_to(P(cal_x + 2.0, cal_y + 1.0, z_cal), force_direct=True, speed=20)
                pipette.move_to(P(cal_x + 2.0, cal_y + 1.0, z_cal + 20), force_direct=True, speed=20)
                lift()  # back to the top: the next stop is the tube, the cart or the trash

                adj = { 'x': xOffset, 'y': yOffset }
                if not x_ok:
                    return adj, False, 'X limit switch not reached within 5mm'
                if not y_ok:
                    return adj, False, 'Y limit switch not reached within 5mm'
                if abs(xOffset) > max_adjust or abs(yOffset) > max_adjust:
                    return adj, False, f'adjust ({xOffset}, {yOffset}) exceeds max_tip_adjust {max_adjust}mm'
                return adj, True, ''

            def _save_real_adjust(adj):
                """A real calibration: kept for Skip Tip Calibration Error runs."""
                try:
                    with open(LAST_TIP_ADJUST_FILE % hostname, 'w') as _f:
                        _json.dump({'adjust': {'x': adj['x'], 'y': adj['y']}, 'at': time.time()}, _f)
                except Exception as _e:
                    protocol.comment(f'Last tip calibration not saved: {_e}')

            def _no_tip_prompt(attempt, why):
                lift()
                pipette.move_to(P(cal_x + 2.0, cal_y + 1.0, z_cal + 60), speed=20)  # planned: XY at the top, then down to the hover
                protocol.comment(f'WARNING: NO TIP DETECTED on the pipette (attempt {attempt}: {why}).')
                protocol.pause(
                    f'NO TIP DETECTED (attempt {attempt}: {why}). The pipette is raised over the '
                    f'calibrator. Push a tip firmly onto the pipette BY HAND (or check the tip rack), '
                    f'then click Resume to calibrate that tip. Cancel/Stop to end the run.'
                )

            if announce:
                # 'ARM PROBING' (the loop's own probe): a status marker for BIMS only.
                # The arm does NOT move on it (Alejandro, 2026-11-06 - it moved too
                # early): the probe is the one tip-presence check this pipette has,
                # and a missing tip pauses below at NO TIP DETECTED. The arm's first
                # grab waits for 'ARM CALIBRATED'. Only the loop passes it; the
                # calibration-check tour (over the stage) never announces.
                arm_mark(announce)
            adj, ok, why = _probe_once()
            if ok and stand_in is not None:
                protocol.comment(f'Tip calibration stood in: adjust x={adj["x"]}, y={adj["y"]}')
                return adj
            if ok:
                protocol.comment(f'Tip calibration OK: adjust x={adj["x"]}, y={adj["y"]}')
                _save_real_adjust(adj)
                return adj

            attempt = 1
            while not ok and 'not reached' in why:
                _no_tip_prompt(attempt, why)
                adj, ok, why = _probe_once()
                attempt += 1
                if ok:
                    protocol.comment(f'Tip calibration OK on hand-inserted tip (attempt {attempt}): adjust x={adj["x"]}, y={adj["y"]}')
                    _save_real_adjust(adj)
                    return adj

            protocol.comment(f'Tip calibration REJECTED ({why}) - retrying with a fresh tip.')
            if pipette.has_tip:
                lift()
                pipette.drop_tip()
            if not protocol.is_simulating() and _tip_index >= len(_all_tips):
                protocol.pause('TIP TRACKER: tiprack exhausted - refill rack, enable "Tiprack Refilled" on next run, then click Resume to continue with current run from A1')
                _tip_index = 0
                pipette.starting_tip = _all_tips[0]
                save_tip_state(0)
            lift()
            pipette.pick_up_tip()
            if not protocol.is_simulating():
                _tip_index += 1
                save_tip_state(_tip_index)
                protocol.comment(f'TIP TRACKER: consumed tip {_all_tips[_tip_index - 1].well_name} (retry) - index {_tip_index}')
            adj, ok, why = _probe_once()
            if ok:
                protocol.comment(f'Tip calibration OK on retry: adjust x={adj["x"]}, y={adj["y"]}')
                _save_real_adjust(adj)
                return adj
            attempt = 1
            while not ok and 'not reached' in why:
                _no_tip_prompt(attempt, why)
                adj, ok, why = _probe_once()
                attempt += 1
                if ok:
                    protocol.comment(f'Tip calibration OK on hand-inserted tip (attempt {attempt}): adjust x={adj["x"]}, y={adj["y"]}')
                    _save_real_adjust(adj)
                    return adj

            # NO NOMINAL FALLBACK - the cart location is taught tip-neutral, so
            # nominal is a known-wrong position, not an uncorrected one.
            raise RuntimeError(
                f'Tip calibration REJECTED twice ({why}). Refusing to continue at nominal: '
                f'the cart location is taught tip-neutral, so nominal is off the hole, not '
                f'merely uncorrected. Check the calibrator fixture, or raise the max tip '
                f'adjust for this robot in BIMS if the reading is genuinely normal for it, then re-run.'
            )

        # ── Stage motion helpers ─────────────────────────────────────────────
        well_prejump_height = 5

        def arrive(t, adjust):
            """Come down onto hole `t`: ALL THE WAY UP first (lift), then ONE planned
            move to the pre-jump height over the hole, tip adjust applied. The
            engine runs that move as XY at the top and then straight down — the
            planner only knows the labware on the deck, not the raised stage, so
            the lift is what keeps the travel clear of the arm and the stage.

            Every move at the stage after this one is force_direct: a bare deck
            point has no labware, so a planned move to it would arc at deck height
            - slow, low, and pointless over one flat cartridge top."""
            name, tx, ty, tz = t
            px, py = tx + adjust['x'], ty + adjust['y']
            lift()
            pipette.move_to(P(px, py, tz + well_prejump_height))
            protocol.delay(seconds=.3)
            return px, py

        def leave(t, adjust):
            """Straight up, all the way: the Z-only home before any travel away
            from the cart (the stage is higher than anything the API knows about)."""
            lift()

        calibration_check_wells = ['X2', 'X8', 'V8', 'V2']  # the cart's 4 corners

        def run_calibration_check(adjust):
            well_z_depth = -float(protocol.params.dispense_depth) + z_offset
            by_name = {t[0]: t for t in targets}
            # Only the corners in the rows this run fills (channels); the first and last hole when none is.
            check_wells = [w for w in calibration_check_wells if w in by_name] or [targets[0][0], targets[-1][0]]
            n = len(check_wells)
            last = None
            for i, well_name in enumerate(check_wells):
                t = by_name[well_name]
                px, py = arrive(t, adjust)
                pipette.move_to(P(px, py, t[3] + well_z_depth), force_direct=True)
                protocol.pause(
                    f'Calibration check {i + 1}/{n}: wax hole {well_name} '
                    f'(adjust x={adjust["x"]}, y={adjust["y"]}). Tip over the WAX hole? '
                    f'Click Resume for the next hole, Cancel/Stop to end.'
                )
                pipette.move_to(P(px, py, t[3] + well_prejump_height), force_direct=True)
                last = t
            if last is not None:
                leave(last, adjust)
            return True

        # ── Tube geometry from the loaded labware (verbatim) ─────────────────
        maximum_volume_per_aspiration = 20
        pipette_tip_capacity = 21
        _wax_tube = tuberack['A3']
        tube_rim_height_2mL = _wax_tube.top().point.z
        tube_bottom_height_lw = _wax_tube.bottom().point.z
        aspirating_z_height_tweak = .25
        max_aspirate_depth = 50 + aspirating_z_height_tweak
        aspirate_remainder = protocol.params.aspirate_remainder

        def source_height(source_volume):
            lookup_table_2mL = {
                50: 3.80, 100: 4.15, 150: 5.65, 200: 6.57, 300: 7.71, 400: 9.90,
                500: 11.10, 750: 15.01, 1000: 19.12, 1500: 26.33, 2000: 33.60, 2250: 37.06,
            }
            tube_bottom_height = tube_bottom_height_lw
            lookup_table_keys_list = list(lookup_table_2mL)
            closet_volume = bisect.bisect_left(list(lookup_table_2mL.keys()), source_volume)
            linear_ratio_between_volumes = (source_volume - lookup_table_keys_list[closet_volume]) / (lookup_table_keys_list[closet_volume + 1] - lookup_table_keys_list[closet_volume])
            tube_liquid_height_correction = (lookup_table_2mL[lookup_table_keys_list[closet_volume + 1]] - lookup_table_2mL[lookup_table_keys_list[closet_volume]]) * linear_ratio_between_volumes
            tube_liquid_height = lookup_table_2mL[lookup_table_keys_list[closet_volume]] + tube_liquid_height_correction
            return tube_bottom_height + tube_liquid_height

        def row_key(well_name):
            return get_well_row(well_name)

        # ── ARM-WAX-LOOP-B: the fill, batch by batch, with ONE tip for the loop ──
        def plan_batches(well_volumes):
            """The carriage protocol's batching, planned up front: batches never
            cross a row and never exceed the usable volume per trip."""
            available_volume = maximum_volume_per_aspiration - aspirate_remainder
            batches = []
            well_index = 0
            while well_index < len(targets):
                batch_volume = 0
                batch_size = 0
                for i in range(well_index, len(targets)):
                    well_name = targets[i][0]
                    vol = well_volumes[COLUMN_GATE.get(get_well_column(well_name), 'wax_gate4')]
                    if batch_volume + vol > available_volume + 1e-9:
                        break
                    if batch_size > 0 and row_key(well_name) != row_key(targets[well_index][0]):
                        break
                    batch_volume += vol
                    batch_size += 1
                if batch_size <= 0:
                    raise RuntimeError(
                        f'ARM LOOP: well {targets[well_index][0]} needs more than the '
                        f'{available_volume}uL usable per aspiration. Lower its gate volume or the aspirate remainder.'
                    )
                batches.append((targets[well_index:well_index + batch_size], batch_volume))
                well_index += batch_size
            return batches

        def tube_depth_for(source_volume, aspirate_volume):
            """How far below the rim the tip end sits to aspirate `aspirate_volume`
            with `source_volume` in the tube: the existing height model, clamped to
            the tube floor + min_tip_clearance. None when the model says too deep."""
            aspirate_end = tube_rim_height_2mL - source_height(source_volume - aspirate_volume)
            aspirate_cover = 2
            if (aspirate_end + aspirate_cover) > max_aspirate_depth:
                return None
            tip_floor_z = tube_bottom_height_lw + float(protocol.params.min_tip_clearance)
            target_below_rim = aspirate_end + aspirate_cover
            target_tip_z = tube_rim_height_2mL - target_below_rim
            if target_tip_z < tip_floor_z:
                target_below_rim = tube_rim_height_2mL - tip_floor_z
                protocol.comment(
                    f'Aspirate clamped to the tube floor: {float(protocol.params.min_tip_clearance)}mm '
                    f'above the bottom ({target_below_rim:.2f}mm below the rim)'
                )
            return target_below_rim

        def settle_after_aspirate(source_well):
            """The settle, touch-off and drip-back the wax recipe always did after
            an aspirate; also what leaving the park does."""
            if not wax:
                return
            pipette.move_to(source_well.top(-2.3))
            protocol.delay(seconds=3)
            pipette.touch_tip(v_offset=-2.3)
            pipette.dispense(.25, source_well.top(), rate=0.5)

        def aspirate_batch(source_well, batch_volume, source_volume):
            """Into the tube (a PLANNED move: lift() ran before leaving the last
            station) and aspirate one batch + the remainder."""
            aspirate_volume = batch_volume + aspirate_remainder
            below_rim = tube_depth_for(source_volume, aspirate_volume)
            if below_rim is None:
                raise RuntimeError('ARM LOOP: cannot aspirate any deeper - the wax tube is too low. Refill it and start the loop again.')
            if wax:
                pipette.aspirate(aspirate_volume, source_well.top(-below_rim))
                protocol.delay(seconds=2)
            else:
                pipette.move_to(source_well.top(-below_rim))
            settle_after_aspirate(source_well)
            return aspirate_volume

        def park(source_well, source_volume, holding_volume):
            """Tip IN the wax at the aspirate height for what it holds, where it
            idles while the arm swaps carts (keeps the wax in the tip warm). A
            PLANNED move: lift() ran before leaving the last station."""
            below_rim = tube_depth_for(source_volume, max(holding_volume, aspirate_remainder))
            if below_rim is None:
                below_rim = tube_rim_height_2mL - (tube_bottom_height_lw + float(protocol.params.min_tip_clearance))
            pipette.move_to(source_well.top(-below_rim))

        def dispense_batch(batch, well_volumes, dispense_rates, adjust):
            """Dispense one batch over the stage: ALL THE WAY UP first (arrive →
            lift), low hops within a row, lift all the way up when done. The
            mid-batch tip swap request is honoured as before. Returns the volume
            dispensed and, when a swap interrupted, (index, mode) of where."""
            dispensed_volume = 0
            well_z_depth = -float(protocol.params.dispense_depth) + z_offset
            last_done = None
            for idx, t in enumerate(batch):
                _swap = take_tip_swap_request()
                if _swap:
                    if last_done is not None:
                        leave(last_done, adjust)
                    return dispensed_volume, (idx, _swap)
                well_name, tx, ty, tz = t
                gate = COLUMN_GATE.get(get_well_column(well_name), 'wax_gate4')
                current_volume = well_volumes[gate]
                current_rate = dispense_rates[gate]
                # Arriving from the tube (idx 0) or a row crossing: ALL THE WAY UP
                # first (arrive → lift). Within a row: a straight hop to the pre-jump
                # height over the next hole (5 mm over the cart, inside its footprint).
                crosses_row = idx > 0 and row_key(well_name) != row_key(batch[idx - 1][0])
                if crosses_row or idx == 0:
                    px, py = arrive(t, adjust)
                else:
                    px, py = tx + adjust['x'], ty + adjust['y']
                    pipette.move_to(P(px, py, tz + well_prejump_height), force_direct=True)
                # Down to the dispense height, then dispense IN PLACE (a dispense
                # given a bare deck point would plan its own deck-high arc first).
                pipette.move_to(P(px, py, tz + well_z_depth), force_direct=True)
                if wax:
                    pipette.dispense(current_volume, rate=current_rate)
                dispensed_volume += current_volume
                last_done = t
                protocol.comment(f'Dispensed {current_volume}uL into well {well_name}')
            if last_done is not None:
                leave(last_done, adjust)
            return dispensed_volume, None

        def do_tip_swap(mode, at_well):
            protocol.comment(f'TIP SWAP requested from BIMS ({mode}) - will continue at well {at_well}.')
            if mode == 'hand':
                _cx, _cy, _cz = protocol.params.cal_x, protocol.params.cal_y, protocol.params.z_cal
                lift()
                pipette.move_to(P(_cx + 2.0, _cy + 1.0, _cz + 60), speed=20)  # planned: XY at the top, then down to the hover
                protocol.pause(
                    f'TIP SWAP (by hand): the pipette is raised over the calibrator. Pull the old tip '
                    f'off and push a NEW tip firmly on, then click Resume - it will calibrate the new '
                    f'tip and continue at well {at_well}. Cancel/Stop to end the run.'
                )
                return pick_up_and_calibrate_tip(pick_up=False)
            return pick_up_and_calibrate_tip()

        def fill_cart(cart_index, barcode, source_well, well_volumes, dispense_rates, source_volume, adjust, batches, first_loaded):
            """One cart: every batch in order. The first batch is already in the
            tip when the run parked with it (first_loaded): leave the park with the
            settle ritual instead of aspirating. Returns (source_volume, adjust)."""
            bi = 0
            loaded = first_loaded
            while bi < len(batches):
                batch, batch_volume = batches[bi]
                _swap = take_tip_swap_request()
                if _swap and not loaded:
                    adjust = do_tip_swap(_swap, batch[0][0])
                if loaded:
                    loaded = False
                    settle_after_aspirate(source_well)
                else:
                    aspirate_batch(source_well, batch_volume, source_volume)
                protocol.comment(f'Processing wells {targets.index(batch[0]) + 1} to {targets.index(batch[-1]) + 1} of {len(targets)}')
                dispensed_volume, swap_at = dispense_batch(batch, well_volumes, dispense_rates, adjust)
                source_volume -= dispensed_volume
                if swap_at is None and bi + 1 == len(batches):
                    # The cart's FINAL row is filled and the tip is out of its last
                    # hole (dispense_batch ends with leave). Alejandro, 2026-11-05:
                    # the arm may begin the WITHDRAW here, while the OT-2 goes to
                    # the tube (blow-out), lifts and parks. BIMS reads this like
                    # 'ARM CLEAR <i>' for the withdraw only (never for a grab or
                    # the fail animation: those still wait for CLEAR / PARKED).
                    arm_mark(f'ARM FILLED {cart_index}')
                if wax:
                    pipette.blow_out(location=source_well.top())
                if swap_at is not None:
                    _idx, _mode = swap_at
                    # Finish the interrupted batch's remaining holes after the swap.
                    rest = batch[_idx:]
                    rest_volume = sum(well_volumes[COLUMN_GATE.get(get_well_column(t[0]), 'wax_gate4')] for t in rest)
                    batches = batches[:bi] + [(rest, rest_volume)] + batches[bi + 1:]
                    adjust = do_tip_swap(_mode, rest[0][0])
                    continue
                bi += 1
            protocol.comment(f'ARM CART {cart_index} FILLED {barcode}')
            return source_volume, adjust

        # ── Volumes ──────────────────────────────────────────────────────────
        dispense = True
        wax = protocol.params.wax
        tube_locations = { 'wax': 'A3' }
        well_volumes = {
            'wax_gate4': protocol.params.vol_gate4,
            'wax_gate3': protocol.params.vol_gate3,
            'wax_gate2': protocol.params.vol_gate2,
            'wax_gate1': protocol.params.vol_gate1,
        }
        dispense_rates = { 'wax_gate4': 0.325, 'wax_gate3': 0.325, 'wax_gate2': 0.325, 'wax_gate1': 0.325 }
        dead_volume = 50
        cart_volume = sum(well_volumes[COLUMN_GATE.get(get_well_column(n), 'wax_gate4')] for n, _, _, _ in targets)
        source_volume = dead_volume + cartridges * cart_volume
        protocol.comment(f"Gate volumes - Gate4: {well_volumes['wax_gate4']}uL, Gate3: {well_volumes['wax_gate3']}uL, Gate2: {well_volumes['wax_gate2']}uL, Gate1: {well_volumes['wax_gate1']}uL")
        protocol.comment(f"Calculated source volume needed for {cartridges} cart(s): {source_volume}uL ({cart_volume}uL per cart + {dead_volume}uL dead volume)")

        # ── ARM-WAX-LOOP-B: the loop ─────────────────────────────────────────
        # Once: start record, tip, probe (unchanged), first batch, park → PARKED 1.
        # Then BIMS drives cart by cart through /data/arm_loop.json (contract §5.4):
        #   scan → lift → scan position → AT_SCAN i → (fill | skip | end)
        #   fill → the 12 holes → tube → next cart's first batch → park → PARKED i+1
        #   skip → tube → park → PARKED i+1        end → trash the tip → home
        # Analysis (is_simulating): the same loop on synthesised records and the
        # stand-in points, with no serial and no probe.
        loop_instructions = ArmLoopInstructions(simulate=protocol.is_simulating(), cartridges=cartridges)
        loop_instructions.start()

        def arm_mark(text):
            """An ARM announcement: the comment BIMS reads from the command log, and
            the same marker told to the arm Pi over the cable the moment it happens."""
            protocol.comment(text)
            m = re.match(r'^ARM\s+(PROBING|CALIBRATED|CLEAR|FILLED|LOOP END)(?:\s+(\d+))?', text)
            if m:
                loop_instructions.announce(m.group(1).replace(' ', '_'), int(m.group(2)) if m.group(2) else None)

        def arm_pause(text):
            """An ARM pause: announced to the Pi first, then the waitForResume BIMS reads."""
            m = re.match(r'^ARM\s+(PARKED|AT_SCAN|NO_INSTRUCTION)\s+(\d+)', text)
            if m:
                loop_instructions.announce(m.group(1), int(m.group(2)))
            protocol.pause(text)
        source_well = tuberack[tube_locations['wax']]
        batches = plan_batches(well_volumes)
        row_total = sum(well_volumes[g] for g in ('wax_gate4', 'wax_gate3', 'wax_gate2', 'wax_gate1'))
        protocol.comment(
            f'Aspirate budget: {maximum_volume_per_aspiration}uL pipette max - '
            f'{aspirate_remainder}uL remainder = {maximum_volume_per_aspiration - aspirate_remainder}uL '
            f'usable per trip; one cartridge row needs {round(row_total, 2)}uL; {len(batches)} trip(s) per cart'
        )
        if row_total > maximum_volume_per_aspiration - aspirate_remainder:
            protocol.comment('NOTE: a full cartridge row does not fit in one aspiration, so rows will be filled in parts.')

        def next_instruction(cart_index):
            """The next fresh record; pauses ARM NO_INSTRUCTION until one arrives."""
            while True:
                rec = loop_instructions.next()
                if rec:
                    try:
                        named = int(rec.get('cart'))
                    except (TypeError, ValueError):
                        named = cart_index
                    if named != cart_index:
                        protocol.comment(f'ARM LOOP: instruction {rec.get("action")} names cart {named}; this run is at cart {cart_index}.')
                    return rec
                arm_pause(f'ARM NO_INSTRUCTION {cart_index}')

        def go_to_scan_position():
            """ALL THE WAY UP, then one planned move to the taught scan point (the
            engine runs it as XY at the top, then straight down). The point was
            taught on the Stage Calibration tab with NO tip, so arm_scan_z is the
            NOZZLE height (the barcode scanner rides on the gantry). With the
            loop's tip on, move_to() places the TIP END, so the target is lowered
            by the rack's tip length; asking for the tip end at the nozzle height
            put the nozzle out of reach and failed the run (2026-10-30)."""
            lift()
            target_z = scan_z
            if pipette.has_tip:
                tip_len = float(tiprack.tip_length)
                target_z = max(MIN_TAUGHT_MM, scan_z - tip_len)
                protocol.comment(f'ARM SCAN: nozzle at z={scan_z}, tip end at z={target_z:.2f}, tip length {tip_len:.2f}')
            else:
                protocol.comment(f'ARM SCAN: nozzle at z={scan_z} (no tip)')
            pipette.move_to(P(scan_x, scan_y, target_z))

        def park_for(cart_index, source_volume, holding, aspirate=True, clear_of=None):
            """Lift, go to the tube, say the stage is clear, then park: with the next
            cart's first batch when a cart remains and nothing is held yet; otherwise
            as the tip is. clear_of = the cart just left (fill / skip): 'ARM CLEAR <i>'
            is emitted only once the planned move to the tube top has COMPLETED -
            the gantry is then at slot 10, never over the stage - so BIMS may let the
            arm withdraw that cart while the tip re-aspirates and parks. None at
            start-up (the tip comes from the calibrator, not the stage)."""
            lift()
            pipette.move_to(source_well.top())
            if clear_of is not None:
                arm_mark(f'ARM CLEAR {clear_of}')
            if aspirate and not holding and cart_index <= cartridges:
                batch, batch_volume = batches[0]
                holding = aspirate_batch(source_well, batch_volume, source_volume)
            park(source_well, source_volume, holding)
            arm_pause(f'ARM PARKED {cart_index}')
            return holding

        def finish(holding, clear_of):
            """end: lift, to the tube (give the held wax back), say the stage is
            clear, trash the tip, home. 'ARM CLEAR <i>' only after the move to the
            tube top has completed - the gantry is at slot 10, not over the stage."""
            lift()
            pipette.move_to(source_well.top())
            if holding and wax:
                pipette.blow_out(location=source_well.top())
            arm_mark(f'ARM CLEAR {clear_of}')
            if pipette.has_tip:
                lift()
                pipette.drop_tip()
            protocol.home()
            arm_mark('ARM LOOP END')
            protocol.comment('ARM STAGE: gantry homed - clear for the arm.')

        if wax and protocol.params.run_calibration_check and not protocol.is_simulating():
            protocol.comment('Calibration check enabled. Picking up tip and calibrating...')
            check_adjust = pick_up_and_calibrate_tip()
            protocol.comment(f'Calibration check adjust: x={check_adjust["x"]}, y={check_adjust["y"]}')
            run_calibration_check(check_adjust)
            protocol.pause('Calibration check done. Click Resume to START THE LOOP with a fresh tip, or Cancel/Stop to end the run.')
            if pipette.has_tip:
                lift()
                pipette.drop_tip()

        # ONE tip for the whole loop (Alejandro, 2026-10-29): picked up and PROBED
        # once here, never changed between carts. The overlap Alejandro specified
        # (2026-10-30): the OT-2 starts and calibrates its tip while the arm waits;
        # 'ARM CALIBRATED' is the moment the arm may start its first grab - from
        # here to 'ARM PARKED 1' the OT-2 only visits the wax tube (never the
        # calibrator or the stage again). It is announced only after a SUCCESSFUL
        # probe, i.e. with a tip on: a missing tip pauses inside the routine
        # (NO TIP DETECTED) and a twice-rejected tip raises, so the arm never
        # starts without one (Alejandro, 2026-11-06). The probe routine's
        # reject-retry with a fresh tip is unchanged.
        adjust = pick_up_and_calibrate_tip(announce='ARM PROBING')
        arm_mark('ARM CALIBRATED')
        protocol.comment(f'ARM LOOP: one tip for the whole loop ({cartridges} cart(s)); adjust x={adjust["x"]}, y={adjust["y"]}')
        cart = 1
        holding = park_for(cart, source_volume, 0)
        while True:
            rec = next_instruction(cart)
            action = rec['action']
            if action == 'scan':
                go_to_scan_position()
                while True:
                    arm_pause(f'ARM AT_SCAN {cart}')
                    rec = next_instruction(cart)
                    action = rec['action']
                    if action != 'scan':
                        break
            if action == 'end':
                try:
                    clear_of = int(rec.get('cart'))
                except (TypeError, ValueError):
                    clear_of = cart
                finish(holding, clear_of)
                break
            if action == 'fill':
                filled = cart
                source_volume, adjust = fill_cart(cart, rec.get('barcode'), source_well, well_volumes, dispense_rates,
                                                  source_volume, adjust, batches, first_loaded=holding > 0)
                cart += 1
                # Leaves the stage: lift, tube top, 'ARM CLEAR <filled>', re-aspirate, park.
                holding = park_for(cart, source_volume, 0, clear_of=filled)
            elif action == 'skip':
                protocol.comment(f'ARM CART {cart} SKIPPED')
                skipped = cart
                cart += 1
                holding = park_for(cart, source_volume, holding, clear_of=skipped)
            else:
                protocol.comment(f'ARM LOOP: unknown instruction {action!r} - ignored.')
    finally:
        if ser and ser.is_open:
            try:
                ser.close()
                protocol.comment('Serial port closed')
            except:
                pass
