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

# Reagent_Filling_GEN7_ArmStage — ONE cartridge on the robot-arm's elevated stage, REAGENTS.
#
# The reagent twin of Wax_Filling_GEN7_ArmStage.py (same stage, same loop, same
# LIFT RULE) for the arm's p300 (BIMS Stage page, Pipette Size p300). The fill
# recipe is the typical Opentrons reagent procedure (Reagent_Filling_GEN7.py) for
# one cart: the standard 24-tube rack in slot 10 with tubes D3-D6, the Biotix
# 200 uL tips in slot 11, the p300 on the LEFT mount, a fresh probed tip for each
# reagent, the same tube height table, aspirate cover, disposal volume, touch tip,
# drip back, dispense 2 mm above the well rim and blow out 2.4 mm off the bottom.
#
#   tube D3  beads    -> column 7 of every filled row (well_2)
#   tube D4  tracer   -> column 5 (well_3)
#   tube D5  wash     -> column 3 (well_4)
#   tube D6  elution  -> column 1 (well_5)
#
# BIMS sends the TAUGHT, TIP-NEUTRAL rim of the cart's FIRST REAGENT WELL (row X,
# column 1 - the reagent well paired with the first wax hole X2) as arm_cart_x/y/z.
# The 12 reagent wells are laid out from it on the same 6 x 9 mm lattice as the wax
# holes, turned by the same cart rotation. This calibration is the arm line's own:
# it never reads or writes the normal reagent fill's deck calibration.
#
# LIFT RULE: the pipette goes ALL THE WAY UP (a Z-only home) before every move
# between stations; see Wax_Filling_GEN7_ArmStage.py.
#
# ARM LOOP: the same instruction channel and markers as the wax stage protocol
# (ARM PROBING / CALIBRATED / PARKED / AT_SCAN / CLEAR / LOOP END). Between carts
# the run parks with a freshly probed tip at the top of the first tube (no liquid
# held). A cart's fill visits the calibrator for each new reagent tip, so the arm
# must stay clear of the deck from the fill instruction until 'ARM CLEAR <i>'.

metadata = {
    'author': 'Brevitest',
    'description': 'Robot-arm stage, reagents: fills the reagent wells of the carts of one robot-arm loop at the taught arm_cart_x/y/z (no deck). Same recipe as Reagent_Filling_GEN7 (tubes D3-D6, p300, a probed tip per reagent); the pipette goes all the way up before every move between stations.',
}

requirements = {"robotType": "OT-2", "apiLevel": "2.19"}

# ── Single-cart geometry ─────────────────────────────────────────────────────
# The reagent wells sit in the odd deck columns (1,3,5,7) of rows X,W,V, each
# +3.301 mm x / +2.099 mm y from the wax hole it pairs with (cart frame, before
# rotation) - so on the same 6.0 mm (-x) by 9.0 mm (-y) lattice.
STAGE_COLS = ('1', '3', '5', '7')          # first reagent well (paired with wax gate 4) -> last
STAGE_ROWS = ('X', 'W', 'V')               # row 1 -> row 3
COL_PITCH_X = -6.0
ROW_PITCH_Y = -9.0
STAGE_WELL_NAMES = [r + c for r in STAGE_ROWS for c in STAGE_COLS]  # X1 X3 X5 X7 W1 ... V7
# Where a reagent well sits from the wax hole it pairs with (stage-geometry.ts REAGENT_HOLE_OFFSET).
REAGENT_FROM_WAX = (3.301, 2.099)

# The four reagents, in the typical procedure's fill order: RTP, tube, column.
REAGENTS = (
    ('well_2', 'D3', '7', 'Beads'),
    ('well_3', 'D4', '5', 'Tracer'),
    ('well_4', 'D5', '3', 'Wash'),
    ('well_5', 'D6', '1', 'Elution'),
)

# Stage row -> the channel checkbox that fills it (C, B, A; the carriage line's RTP names).
STAGE_ROW_CHANNEL = {'X': 'row_pattern_0', 'W': 'row_pattern_1', 'V': 'row_pattern_2'}

# The typical reagent procedure's constants (Reagent_Filling_GEN7.py, standard rack).
TUBE_RIM_HEIGHT = 89.0            # deck mm to the 2 mL tube rim
TUBE_BOTTOM_HEIGHT = 48.20        # deck mm to the tube's inner bottom
ASPIRATE_COVER = 2.0              # tip this far below the liquid left after the aspirate
DISPOSAL_VOLUME = 10.0
ASPIRATE_REMAINDER = 1.979
MAXIMUM_VOLUME_PER_ASPIRATION = 200.0
PIPETTE_TIP_CAPACITY = 210.0
DEAD_VOLUME = 50.0
BLOW_OUT_ABOVE_BOTTOM = 2.4
DISPENSE_RATE = 0.325
LOOKUP_TABLE = (
    (50, 0.01), (100, 0.02), (150, 0.03), (200, 1.27), (300, 2.41), (400, 4.60),
    (500, 5.80), (750, 9.71), (1000, 13.82), (1500, 22.03), (2000, 28.30), (2250, 31.76),
)


def liquid_height(volume):
    """Liquid height above the tube's inner bottom (mm) for `volume` uL: the
    typical procedure's table, interpolated, clamped to its ends."""
    vols = [v for v, _ in LOOKUP_TABLE]
    hs = [h for _, h in LOOKUP_TABLE]
    if volume <= vols[0]:
        return hs[0]
    if volume >= vols[-1]:
        return hs[-1]
    i = bisect.bisect_left(vols, volume)
    f = (volume - vols[i - 1]) / (vols[i] - vols[i - 1])
    return hs[i - 1] + (hs[i] - hs[i - 1]) * f


def aspirate_depth_below_rim(source_volume, aspirate_volume, min_tip_clearance):
    """How far below the tube rim the tip end aspirates: aspirate_cover under the
    liquid left after the aspirate, never closer than min_tip_clearance to the
    bottom (the typical procedure's tip position equation, HEIGHT_ADJUST 0)."""
    target = TUBE_BOTTOM_HEIGHT + liquid_height(source_volume - aspirate_volume) - ASPIRATE_COVER
    floor = TUBE_BOTTOM_HEIGHT + float(min_tip_clearance)
    return TUBE_RIM_HEIGHT - max(target, floor)


def plan_trips(n_wells, well_volume):
    """Wells per aspiration (the typical procedure's floor((200 - remainder) / volume))
    and the trips one reagent of one cart takes: a list of well counts."""
    per = int(math.floor((MAXIMUM_VOLUME_PER_ASPIRATION - ASPIRATE_REMAINDER) / float(well_volume)))
    if per <= 0:
        raise RuntimeError(f'ARM REAGENT: {well_volume} uL per well does not fit one aspiration.')
    trips = []
    left = n_wells
    while left > 0:
        trips.append(min(per, left))
        left -= per
    return trips


def channel_rows(params):
    """The stage rows this run fills, from the channel checkboxes, in fill
    order. Every box off means all three."""
    rows = [r for r in STAGE_ROWS if bool(getattr(params, STAGE_ROW_CHANNEL[r], True))]
    return rows or list(STAGE_ROWS)

# A taught coordinate below this is "never taught" (the RTP defaults are 0 and
# the deck's front-left corner is NOT where a cart is). Refused before any motion.
MIN_TAUGHT_MM = 1.0


# ── ARM-WAX-LOOP-B: one run per loop, driven by BIMS through an instruction file ──
# (docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md §5). The bridge daemon writes
# /data/arm_loop.json for BIMS; this protocol reads it after every pause. Between
# carts the run parks at the top of the first tube with the next cart's probed tip.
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
    reagent in the tip. The public API has no other way up: move_to(minimum_z_height=)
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
    """The 12 reagent-well rim points of ONE cartridge whose FIRST reagent well
    (row X, column 1 - paired with wax hole X2) has its rim at (x0, y0, z0),
    deck frame, mm, turned rotation_deg CCW from above about that well (the same
    rotation as the wax holes), each then moved by its correction.

    Returns [(well_name, x, y, z), ...] in lattice order: row X columns 1,3,5,7,
    then rows W and V. Module-level and pure so it can be unit tested.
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
        variable_name="reagent",
        display_name="Reagent",
        description="Determines whether reagent is dispensed (off = the same moves with no plunger).",
        default=True
    )

    # ── The cart on the arm's stage ───────────────────────────────────────────
    # BIMS sends the taught, TIP-NEUTRAL rim of the cart's first reagent well
    # (row X, column 1). Defaults are 0 = "not taught" and the run refuses to move.
    parameters.add_float(variable_name="arm_cart_x", display_name="Arm cart X (deck mm)",
        description="Taught X of the cart's first reagent well on the arm's stage. 0 = not taught.",
        default=0.0, minimum=0.0, maximum=400.0, unit="mm")
    parameters.add_float(variable_name="arm_cart_y", display_name="Arm cart Y (deck mm)",
        description="Taught Y of the cart's first reagent well on the arm's stage. 0 = not taught.",
        default=0.0, minimum=0.0, maximum=400.0, unit="mm")
    parameters.add_float(variable_name="arm_cart_z", display_name="Arm cart Z (deck mm)",
        description="Taught Z of the first reagent well's RIM (tip end). 0 = not taught.",
        default=0.0, minimum=0.0, maximum=250.0, unit="mm")
    parameters.add_float(variable_name="arm_cart_rotation_deg", display_name="Cart rotation on the stage",
        description="CCW from above about the first well. 90 = the arm's stage, gates to the front; 0 = carriage.",
        default=90.0, minimum=-360.0, maximum=360.0, unit="deg")

    # ── The arm loop: one run serves a whole loop of carts ───────────────────
    parameters.add_int(variable_name="cartridges", display_name="Carts this run serves",
        description="How many carts this run serves (the BIMS loop's requested runs).",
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

    # ── Which channels (rows) and which reagents ─────────────────────────────
    # As the typical procedure: every row and every reagent by default.
    parameters.add_bool(variable_name="row_pattern_0", display_name="Channel C",
        description="Fill channel C (row X, the first row from the taught well) on every cart.", default=True)
    parameters.add_bool(variable_name="row_pattern_1", display_name="Channel B",
        description="Fill channel B (row W, the middle row) on every cart.", default=True)
    parameters.add_bool(variable_name="row_pattern_2", display_name="Channel A",
        description="Fill channel A (row V, the last row from the taught well) on every cart.", default=True)
    parameters.add_bool(variable_name="well_2", display_name="Well 2 Beads (D3)",
        description="Fill column 7 from tube D3.", default=True)
    parameters.add_bool(variable_name="well_3", display_name="Well 3 Tracer (D4)",
        description="Fill column 5 from tube D4.", default=True)
    parameters.add_bool(variable_name="well_4", display_name="Well 4 Wash (D5)",
        description="Fill column 3 from tube D5.", default=True)
    parameters.add_bool(variable_name="well_5", display_name="Well 5 Elution (D6)",
        description="Fill column 1 from tube D6.", default=True)
    parameters.add_float(variable_name="well_volume", display_name="Volume Per Well",
        description="Reagent dispensed into each well (the typical procedure: 19 uL).",
        default=19.0, minimum=1.0, maximum=100.0, unit="uL")

    # ── Per-well corrections (Stage Calibration Studio) ──────────────────────
    for i, name in enumerate(STAGE_WELL_NAMES, start=1):
        for axis in ('dx', 'dy', 'dz'):
            parameters.add_float(variable_name=hole_offset_param(i, axis), display_name="Well %d (%s) %s" % (i, name, axis),
                description="Per-well correction for %s in mm (Stage calibration), added after the cart rotation." % name,
                default=0.0, minimum=-5.0, maximum=5.0, unit="mm")

    parameters.add_bool(
        variable_name="use_tip_calibration",
        display_name="USE TIP CALIBRATION",
        description="ON = shift X/Y by the calibrator probe adjust (the cart is taught tip-neutral). OFF = nominal.",
        default=True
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
    parameters.add_bool(
        variable_name="run_calibration_check",
        display_name="RUN CALIBRATION CHECK",
        description="Visit the cart's 4 corner reagent wells with the real fill motion and pause at each first.",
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
    parameters.add_int(
        variable_name="bims_next_tip_index",
        display_name="BIMS next tip",
        description="Next fresh tip BIMS counts (0 = A1, column by column). -1 = the tracker only.",
        default=-1,
        minimum=-1,
        maximum=95
    )
    parameters.add_bool(
        variable_name="bims_tip_exact",
        display_name="BIMS next tip is exact",
        description="True = set by hand in BIMS: start there even behind the tracker.",
        default=False
    )

    # How far BELOW the well rim the tip stops to dispense. Default -2.0 = 2 mm
    # ABOVE the rim, where the typical procedure dispenses (top(-3) + 5).
    parameters.add_float(
        variable_name="dispense_depth",
        display_name="Reagent dispense depth (mm)",
        description="How far below the well rim the tip dispenses. Negative = above it.",
        default=-2.0,
        minimum=-5.0,
        maximum=3.0,
        unit="mm",
    )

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
        description="Tip-calibration probe Z (p300 200uL reagent tip).",
        default=40.8, minimum=0.0, maximum=200.0, unit="mm")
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
    tuberack = protocol.load_labware('custom_2ml_24_tube_rack', 10)
    tiprack = protocol.load_labware('cosmas_and_damian_biotix_96_200ul_tiprack', 11)
    pipette = protocol.load_instrument('p300_single_gen2', mount='left', tip_racks=[tiprack])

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
                'robot-arm Stage page (p300); this protocol never guesses where the cart is.'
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
        protocol.comment(f'ARM STAGE: channels - filling rows {", ".join(fill_rows)} ({len(targets)} wells per cart); '
                         f'skipping {", ".join(skipped_rows)}.')
    protocol.comment(f'ARM STAGE: first reagent well at x={cart_x} y={cart_y} z={cart_z}, rotation {cart_rot} deg; '
                     f'{len(targets)} wells: ' + ', '.join(f'{n}({x:.2f},{y:.2f},{z:.2f})' for n, x, y, z in targets))
    corrected = [(STAGE_WELL_NAMES[i], o) for i, o in enumerate(hole_offsets) if any(abs(v) > 1e-9 for v in o)]
    if corrected:
        protocol.comment('ARM STAGE: per-well corrections: ' + ', '.join(f'{n} ({o[0]:+.2f},{o[1]:+.2f},{o[2]:+.2f})' for n, o in corrected))

    # ── Persistent tip tracking (verbatim from the carriage protocol) ───────
    import json as _json
    import os as _os

    _tip_state_path = f'/data/tip_tracker_reagent_{hostname}.json'  # the slot-11 200 uL rack, shared with the typical reagent fill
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
                protocol.comment('Per-tip calibration DISABLED - nominal reagent well position, no X/Y probe.')
                return { 'x': 0.0, 'y': 0.0 }
            if protocol.is_simulating():
                protocol.comment('ARM LOOP: analysis - no serial, no X/Y probe (adjust 0, 0).')
                return { 'x': 0.0, 'y': 0.0 }

            max_adjust = float(protocol.params.max_tip_adjust)

            def _probe_once():
                lift()  # from the tip rack / the hover / the cart: XY at the top, then down onto the calibrator
                pipette.move_to(P(cal_x, cal_y, z_cal), speed=None)

                # The REAGENT recipe (Reagent_Filling_GEN7.py): the 200 uL tip's start points.
                x_pos = cal_x - 1.4
                y_pos = cal_y - 7.0
                pipette.move_to(P(x_pos, y_pos, z_cal), force_direct=True, speed=20)
                limit_reached = False
                shift = 0.1
                try:
                    serial_write_with_retry(ser, b'X')
                except Exception as e:
                    protocol.comment(f'Error writing to serial during X calibration: {str(e)}')
                    return { 'x': 0.0, 'y': 0.0 }, False, 'serial write failed (X)'

                while (not limit_reached):
                    pipette.move_to(P(x_pos - shift, y_pos, z_cal), force_direct=True, speed=5)
                    shift += 0.1
                    if (shift > 5):
                        break
                    original_timeout = ser.timeout
                    ser.timeout = 0.01
                    try:
                        response = ser.read(1)
                        limit_reached = response == b'X'
                    finally:
                        ser.timeout = original_timeout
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
                        serial_write_with_retry(ser, b'Y')
                    except Exception as e:
                        protocol.comment(f'Error writing to serial during Y calibration: {str(e)}')
                        return { 'x': xOffset, 'y': 0.0 }, False, 'serial write failed (Y)'

                    while (not limit_reached):
                        pipette.move_to(P(x_pos, y_pos - shift, z_cal), force_direct=True, speed=5)
                        shift += 0.1
                        if (shift > 5):
                            break
                        original_timeout = ser.timeout
                        ser.timeout = 0.01
                        try:
                            response = ser.read(1)
                            limit_reached = response == b'Y'
                        finally:
                            ser.timeout = original_timeout
                    y_ok = limit_reached
                    yOffset = round(offset['y'] - shift, 1)

                # Retract off the fixture (the reagent retract point), then lift.
                pipette.move_to(P(cal_x, cal_y, z_cal), force_direct=True, speed=20)
                pipette.move_to(P(cal_x, cal_y, z_cal + 20), force_direct=True, speed=20)
                lift()  # back to the top: the next stop is the tube, the cart or the trash

                adj = { 'x': xOffset, 'y': yOffset }
                if not x_ok:
                    return adj, False, 'X limit switch not reached within 5mm'
                if not y_ok:
                    return adj, False, 'Y limit switch not reached within 5mm'
                if abs(xOffset) > max_adjust or abs(yOffset) > max_adjust:
                    return adj, False, f'adjust ({xOffset}, {yOffset}) exceeds max_tip_adjust {max_adjust}mm'
                return adj, True, ''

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
            if ok:
                protocol.comment(f'Tip calibration OK: adjust x={adj["x"]}, y={adj["y"]}')
                return adj

            attempt = 1
            while not ok and 'not reached' in why:
                _no_tip_prompt(attempt, why)
                adj, ok, why = _probe_once()
                attempt += 1
                if ok:
                    protocol.comment(f'Tip calibration OK on hand-inserted tip (attempt {attempt}): adjust x={adj["x"]}, y={adj["y"]}')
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
                return adj
            attempt = 1
            while not ok and 'not reached' in why:
                _no_tip_prompt(attempt, why)
                adj, ok, why = _probe_once()
                attempt += 1
                if ok:
                    protocol.comment(f'Tip calibration OK on hand-inserted tip (attempt {attempt}): adjust x={adj["x"]}, y={adj["y"]}')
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

        calibration_check_wells = ['X1', 'X7', 'V7', 'V1']  # the cart's 4 corner reagent wells

        def run_calibration_check(adjust):
            well_z_depth = -float(protocol.params.dispense_depth) + z_offset
            by_name = {t[0]: t for t in targets}
            check_wells = [w for w in calibration_check_wells if w in by_name] or [targets[0][0], targets[-1][0]]
            n = len(check_wells)
            last = None
            for i, well_name in enumerate(check_wells):
                t = by_name[well_name]
                px, py = arrive(t, adjust)
                pipette.move_to(P(px, py, t[3] + well_z_depth), force_direct=True)
                protocol.pause(
                    f'Calibration check {i + 1}/{n}: reagent well {well_name} '
                    f'(adjust x={adjust["x"]}, y={adjust["y"]}). Tip over the REAGENT well? '
                    f'Click Resume for the next well, Cancel/Stop to end.'
                )
                pipette.move_to(P(px, py, t[3] + well_prejump_height), force_direct=True)
                last = t
            if last is not None:
                leave(last, adjust)
            return True

        # ── The recipe (the typical reagent procedure, one cart at a time) ────
        reagent = bool(protocol.params.reagent)
        well_volume = float(protocol.params.well_volume)
        min_tip_clearance = float(protocol.params.min_tip_clearance)
        well_z_depth = -float(protocol.params.dispense_depth) + z_offset
        reagents = [r for r in REAGENTS if bool(getattr(protocol.params, r[0], True))]
        if not reagents:
            raise RuntimeError('ARM REAGENT: every reagent (well_2 ... well_5) is off - nothing to fill.')
        wells_for = {key: [t for t in targets if get_well_column(t[0]) == col] for key, _tube, col, _label in reagents}
        source_volumes = {key: DEAD_VOLUME + cartridges * well_volume * len(wells_for[key]) for key, _t, _c, _l in reagents}
        for key, tube, col, label in reagents:
            protocol.comment(f'{label}: tube {tube} -> column {col} ({len(wells_for[key])} wells per cart); '
                             f'{source_volumes[key]:.1f}uL needed for {cartridges} cart(s) incl. {DEAD_VOLUME}uL dead volume')
        first_tube = tuberack[reagents[0][1]]

        def dispense_reagent(key, tube, adjust):
            """One reagent into this cart's wells of its column: the typical
            procedure's trips (aspirate below the liquid, touch tip, drip 0.25 uL
            back, dispense each well 2 mm above the rim by default, blow out 2.4 mm
            off the tube bottom). Every station change goes ALL THE WAY UP first."""
            source_well = tuberack[tube]
            wells = wells_for[key]
            trips = plan_trips(len(wells), well_volume)
            wi = 0
            for ti, n in enumerate(trips):
                batch = wells[wi:wi + n]
                aspirate_volume = n * well_volume + DISPOSAL_VOLUME + ASPIRATE_REMAINDER
                if aspirate_volume > PIPETTE_TIP_CAPACITY:
                    protocol.comment(f'WARNING: aspirate volume {aspirate_volume:.1f}uL exceeds tip capacity {PIPETTE_TIP_CAPACITY}uL')
                below_rim = aspirate_depth_below_rim(source_volumes[key], aspirate_volume, min_tip_clearance)
                protocol.comment(f'  {tube} trip {ti + 1}/{len(trips)}: {n} wells, aspirate {aspirate_volume:.1f}uL '
                                 f'{below_rim:.1f}mm below the rim ({source_volumes[key]:.0f}uL in the tube)')
                lift()
                if reagent:
                    pipette.aspirate(aspirate_volume, source_well.top(-below_rim))
                    pipette.touch_tip()
                    if pipette.current_volume > 0.25:
                        pipette.dispense(0.25, source_well.top(), rate=DISPENSE_RATE)
                else:
                    pipette.move_to(source_well.top(-below_rim))
                    pipette.touch_tip()
                    pipette.move_to(source_well.top())
                last = None
                for idx, t in enumerate(batch):
                    name, tx, ty, tz = t
                    crosses_row = idx > 0 and get_well_row(name) != get_well_row(batch[idx - 1][0])
                    if idx == 0 or crosses_row:
                        px, py = arrive(t, adjust)
                    else:
                        px, py = tx + adjust['x'], ty + adjust['y']
                        pipette.move_to(P(px, py, tz + well_prejump_height), force_direct=True)
                    pipette.move_to(P(px, py, tz + well_z_depth), force_direct=True)
                    if reagent:
                        pipette.dispense(well_volume, rate=DISPENSE_RATE)
                    pipette.move_to(P(px, py, tz + well_prejump_height), force_direct=True)
                    protocol.delay(seconds=0.25)
                    source_volumes[key] -= well_volume
                    last = t
                    protocol.comment(f'Dispensed {well_volume}uL of {key} into well {name}')
                if last is not None:
                    leave(last, adjust)
                if reagent:
                    pipette.blow_out(location=source_well.bottom(BLOW_OUT_ABOVE_BOTTOM))
                    if ti + 1 < len(trips) or len(trips) == 1:
                        pipette.blow_out(location=source_well.bottom(BLOW_OUT_ABOVE_BOTTOM))
                wi += n

        def drop_tip():
            if pipette.has_tip:
                lift()
                pipette.drop_tip()

        def fill_cart(cart_index, barcode, adjust):
            """One cart, reagent by reagent, a fresh probed tip for each (the first
            one is the tip the run parked with). Ends with NO tip on."""
            for i, (key, tube, col, label) in enumerate(reagents):
                if i > 0 or not pipette.has_tip:
                    adjust = pick_up_and_calibrate_tip()
                protocol.comment(f'ARM CART {cart_index}: {label} ({key}) from {tube} into column {col}')
                dispense_reagent(key, tube, adjust)
                drop_tip()
            protocol.comment(f'ARM CART {cart_index} FILLED {barcode}')

        # ── The arm loop ─────────────────────────────────────────────────────
        # Once: start record, tip, probe, park at the first tube -> PARKED 1.
        # Then BIMS drives cart by cart through /data/arm_loop.json:
        #   scan -> lift -> scan position -> AT_SCAN i -> (fill | skip | end)
        #   fill -> each reagent with its own probed tip -> next cart's tip probed
        #        -> tube top -> CLEAR i -> PARKED i+1
        #   skip -> tube top -> CLEAR i -> PARKED i+1      end -> trash the tip -> home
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
            """ALL THE WAY UP, then one planned move to the taught scan point. The
            point was taught with NO tip (nozzle height), so with a tip on the
            target is lowered by the rack's tip length."""
            lift()
            target_z = scan_z
            if pipette.has_tip:
                tip_len = float(tiprack.tip_length)
                target_z = max(MIN_TAUGHT_MM, scan_z - tip_len)
                protocol.comment(f'ARM SCAN: nozzle at z={scan_z}, tip end at z={target_z:.2f}, tip length {tip_len:.2f}')
            else:
                protocol.comment(f'ARM SCAN: nozzle at z={scan_z} (no tip)')
            pipette.move_to(P(scan_x, scan_y, target_z))

        def park_for(cart_index, clear_of=None):
            """Lift, go to the top of the first tube, say the stage is clear, park
            there. 'ARM CLEAR <i>' only once the move to the tube top has completed -
            the gantry is then at slot 10, never over the stage."""
            lift()
            pipette.move_to(first_tube.top())
            if clear_of is not None:
                arm_mark(f'ARM CLEAR {clear_of}')
            arm_pause(f'ARM PARKED {cart_index}')

        def finish(clear_of):
            """end: lift, to the tube top, say the stage is clear, trash the tip, home."""
            lift()
            pipette.move_to(first_tube.top())
            arm_mark(f'ARM CLEAR {clear_of}')
            drop_tip()
            protocol.home()
            arm_mark('ARM LOOP END')
            protocol.comment('ARM STAGE: gantry homed - clear for the arm.')

        if protocol.params.run_calibration_check and not protocol.is_simulating():
            protocol.comment('Calibration check enabled. Picking up tip and calibrating...')
            check_adjust = pick_up_and_calibrate_tip()
            protocol.comment(f'Calibration check adjust: x={check_adjust["x"]}, y={check_adjust["y"]}')
            run_calibration_check(check_adjust)
            protocol.pause('Calibration check done. Click Resume to START THE LOOP with a fresh tip, or Cancel/Stop to end the run.')
            drop_tip()

        # The first cart's first tip, probed while the arm waits; 'ARM CALIBRATED'
        # is when the arm may start its first grab (announced only with a tip on).
        adjust = pick_up_and_calibrate_tip(announce='ARM PROBING')
        arm_mark('ARM CALIBRATED')
        cart = 1
        park_for(cart)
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
                finish(clear_of)
                break
            if action == 'fill':
                filled = cart
                fill_cart(cart, rec.get('barcode'), adjust)
                cart += 1
                if cart <= cartridges:
                    # The next cart's first tip, probed before the stage is called clear.
                    adjust = pick_up_and_calibrate_tip()
                park_for(cart, clear_of=filled)
            elif action == 'skip':
                protocol.comment(f'ARM CART {cart} SKIPPED')
                skipped = cart
                cart += 1
                park_for(cart, clear_of=skipped)
            else:
                protocol.comment(f'ARM LOOP: unknown instruction {action!r} - ignored.')
    finally:
        if ser and ser.is_open:
            try:
                ser.close()
                protocol.comment('Serial port closed')
            except:
                pass
