"""probeTip: pick_up_and_calibrate_tip(pick_up=False) from
protocols/Wax_Filling_GEN7_ArmStage.py, every branch kept (spec §6.4), with a
faster search than the .py's (Experimental mode, 2026-12-08):

  * Coarse-to-fine. Each sweep steps 1.0 mm until the limit switch answers,
    backs off 1.0 mm, re-arms the switch (dropping any stale or bounce bytes
    first) and steps 0.1 mm to the trip point.
    The result is the .py's: the same 0.1 mm grid, the same coordinates, the
    same adjust formula, the same 5 mm range and the same refusals.
  * No rise to z_cal + 20 before the closing lift: the lift is a Z-only home
    at the same x/y, so the rise added nothing.

The motion goes through `ops`, which the executor supplies:
  ops.lift()                                  Z-only home (the .py's lift())
  ops.move(x, y, z, direct, speed)            moveToCoordinates (speed None = omitted)
  ops.pause(reason)                           hold until Resume (raises on Stop)
  ops.has_tip() / ops.drop_tip() / ops.pick_up_next()
  ops.comment(text)                           a note in the journal
`ser` is the calibrator's serial port (write/flush/read/timeout).
"""
from calibrator import serial_write_with_retry

# The wax p20 tip's sweep starts and exit, relative to the calibrator (types.ts WAX_PROBE_GEOMETRY).
# 0.7.0: a probeTip step's `geometry` replaces it (the reagent p300 tip's X start is -1.4, -7.0).
WAX_GEOMETRY = {'xStart': {'dx': -0.6, 'dy': -6.5}, 'yStart': {'dx': 8.829, 'dy': -7.5}, 'exit': {'dx': 2.0, 'dy': 1.0}}


def geometry_of(step_or_geometry):
    """A step's geometry (or a geometry), the wax one when absent."""
    g = step_or_geometry
    if isinstance(g, dict) and 'xStart' not in g:
        g = g.get('geometry')
    return g if isinstance(g, dict) and g.get('xStart') else WAX_GEOMETRY

FINE_STEP_MM = 0.1        # the .py's step: the resolution of the result
FINE_PER_COARSE = 10      # COARSE_STEP_MM = 1.0 mm = 10 fine steps
COARSE_STEP_MM = FINE_STEP_MM * FINE_PER_COARSE
LAST_READ = 49            # the .py reads after steps 1..49 (shift 0.1 .. 4.9); its step 50 is never read
STEP_SPEED = 5            # mm/s, every move against or away from a switch (the .py's sweep speed)
READ_TIMEOUT_S = 0.01     # the .py's read after each step


class ProbeRejected(RuntimeError):
    """Rejected twice (or once with no fresh-tip retry): the run fails with this message."""


class _ArmFailed(Exception):
    pass


def shift_at(n):
    """The .py's `shift` at its n-th step (0.1, then 0.1 added per step, by
    float addition), so every coordinate is the same double the .py sends.
    0 = the sweep's start point."""
    s = 0.0
    for _ in range(n):
        s += FINE_STEP_MM  # 0.0 + 0.1 is exactly the .py's starting 0.1
    return s


def _arm(ser, byte):
    """Ask the calibrator to report `byte` when its switch closes, first dropping
    whatever it sent before (an earlier trip and any bounce), which the .py
    left in the buffer for the next sweep's reads to find."""
    try:
        ser.reset_input_buffer()
        serial_write_with_retry(ser, byte)
    except Exception as e:
        raise _ArmFailed(e)


def _tripped(ser, byte):
    original_timeout = ser.timeout
    ser.timeout = READ_TIMEOUT_S
    try:
        return ser.read(1) == byte
    finally:
        ser.timeout = original_timeout


def _fine(ops, ser, byte, at, n):
    """0.1 mm steps from step n: the step whose read trips, or None by LAST_READ."""
    while n < LAST_READ:
        n += 1
        ops.move(*at(n))
        if _tripped(ser, byte):
            return n
    return None


def sweep(ops, ser, byte, at, reenter):
    """One sweep (the switch is armed): the .py step (1..LAST_READ) whose read
    the switch answers, or None. at(n) gives the move args for step n (0 = the
    start point); reenter is the way back to the start point along the path
    the tip came in by, ending on the start point.

    Coarse steps land on the .py's own steps 10, 20, 30, 40. After a coarse
    trip at step c the tip backs off to c - 10, which the coarse pass read
    open, re-arms and searches in 0.1 mm steps. The search goes on past c
    (c was a false trip) up to the .py's last read.

    When the fine search trips on its FIRST step, the switch may not have
    opened on the back-off (a switch opens later than it closes) or a bounce
    byte came late. It backs off one more coarse step and searches again. From
    the start point there is no backing off along the sweep: it leaves the way
    it came in, comes back to the start point and searches exactly as the .py
    does."""
    n = 0
    trip = None
    for c in range(FINE_PER_COARSE, LAST_READ + 1, FINE_PER_COARSE):
        ops.move(*at(c))
        if _tripped(ser, byte):
            trip = c
            break
        n = c
    if trip is None:
        return _fine(ops, ser, byte, at, n)  # still armed: nothing tripped
    back = trip - FINE_PER_COARSE
    while True:
        ops.move(*at(back))
        _arm(ser, byte)
        hit = _fine(ops, ser, byte, at, back)
        if hit is None or hit > back + 1:
            return hit
        if back == 0:
            break
        back = max(back - FINE_PER_COARSE, 0)
    for m in reenter:
        ops.move(*m)
    _arm(ser, byte)
    return _fine(ops, ser, byte, at, 0)


def probe_once(ops, ser, cal_x, cal_y, z_cal, baseline, max_adjust, geometry=None):
    """_probe_once: (adj, ok, why)."""
    g = geometry_of(geometry)
    ops.lift()  # from the tip rack / the hover / the cart: XY at the top, then down onto the calibrator
    ops.move(cal_x, cal_y, z_cal, False, None)

    x_pos = cal_x + float(g['xStart']['dx'])
    y_pos = cal_y + float(g['xStart']['dy'])
    ops.move(x_pos, y_pos, z_cal, True, 20)
    try:
        _arm(ser, b'X')
        x_hit = sweep(ops, ser, b'X', lambda n: (x_pos - shift_at(n), y_pos, z_cal, True, STEP_SPEED),
                      [(cal_x, cal_y, z_cal, True, 20), (x_pos, y_pos, z_cal, True, 20)])
    except _ArmFailed as e:
        ops.comment('Error writing to serial during X calibration: %s' % e)
        return {'x': 0.0, 'y': 0.0}, False, 'serial write failed (X)'
    x_ok = x_hit is not None
    # The .py: offset = baseline - shift, its shift one step past the trip (5.1 when never reached).
    x_offset = round(baseline[0] - shift_at((x_hit if x_ok else LAST_READ + 1) + 1), 1)

    y_offset = 0.0
    y_ok = False
    if x_ok:
        x_end = (x_pos - shift_at(x_hit), y_pos, z_cal, True, 20)  # where the X sweep ended
        x_pos = cal_x + float(g['yStart']['dx'])
        y_pos = cal_y + float(g['yStart']['dy'])
        ops.move(x_pos, y_pos, z_cal, True, 20)
        try:
            _arm(ser, b'Y')
            y_hit = sweep(ops, ser, b'Y', lambda n: (x_pos, y_pos - shift_at(n), z_cal, True, STEP_SPEED),
                      [x_end, (x_pos, y_pos, z_cal, True, 20)])
        except _ArmFailed as e:
            ops.comment('Error writing to serial during Y calibration: %s' % e)
            return {'x': x_offset, 'y': 0.0}, False, 'serial write failed (Y)'
        y_ok = y_hit is not None
        y_offset = round(baseline[1] - shift_at((y_hit if y_ok else LAST_READ + 1) + 1), 1)

    ops.move(cal_x + float(g['exit']['dx']), cal_y + float(g['exit']['dy']), z_cal, True, 20)  # off the switches, over the calibrator's middle
    # One Z-only home, straight up from here. It must stay a full home: 'Signal Calibrated'
    # follows and lets the arm play, and only the top of travel is outside the calibrator zone
    # (liftedZ 150). The .py's rise to z_cal + 20 first is dropped: it is the same straight line.
    ops.lift()

    adj = {'x': x_offset, 'y': y_offset}
    if not x_ok:
        return adj, False, 'X limit switch not reached within 5mm'
    if not y_ok:
        return adj, False, 'Y limit switch not reached within 5mm'
    if abs(x_offset) > max_adjust or abs(y_offset) > max_adjust:
        return adj, False, 'adjust (%s, %s) exceeds max_tip_adjust %smm' % (x_offset, y_offset, max_adjust)
    return adj, True, ''


class StandInSwitch(object):
    """Skip Tip Calibration Error (2026-12-09): stands in for the calibrator's
    serial port. The probe makes every move it makes on a real tip; this
    'switch' clicks when the tip reaches the step the last real calibration
    tripped at, so the run takes the same path and the same time and fills
    with that calibration. The executor reports each move with at(x, y).

    X sweeps run from the geometry's X start (wax cal_x - 0.6) toward -x, Y
    sweeps from its Y start (wax cal_y - 7.5) toward -y (probe_once). Like the
    calibrator, it answers once per arming."""

    def __init__(self, cal_x, cal_y, x_hit, y_hit, geometry=None):
        g = geometry_of(geometry)
        self.x_hit, self.y_hit = x_hit, y_hit
        self.trip_x = cal_x + float(g['xStart']['dx']) - shift_at(x_hit)
        self.trip_y = cal_y + float(g['yStart']['dy']) - shift_at(y_hit)
        self.armed = None
        self.pos = None
        self.timeout = None

    def at(self, x, y):
        self.pos = (float(x), float(y))

    def reset_input_buffer(self):
        pass

    def write(self, data):
        self.armed = bytes(data)

    def flush(self):
        pass

    def read(self, n=1):
        if self.armed is None or self.pos is None:
            return b''
        x, y = self.pos
        hit = ((self.armed == b'X' and x <= self.trip_x + 1e-6) or
               (self.armed == b'Y' and y <= self.trip_y + 1e-6))
        if not hit:
            return b''
        byte, self.armed = self.armed, None
        return byte


def stand_in_hits(baseline, adjust):
    """The X and Y steps a real probe trips at to give `adjust` (the .py's
    offset = baseline - shift(step + 1)), kept to steps 1..LAST_READ. No
    earlier calibration: the steps nearest an adjust of 0."""
    target = adjust if isinstance(adjust, dict) else {'x': 0.0, 'y': 0.0}
    out = []
    for i, k in ((0, 'x'), (1, 'y')):
        try:
            n = int(round((float(baseline[i]) - float(target[k])) / FINE_STEP_MM)) - 1
        except (KeyError, TypeError, ValueError, IndexError):
            n = 1
        out.append(min(max(n, 1), LAST_READ))
    return out[0], out[1]


def no_tip_prompt(ops, cal_x, cal_y, z_cal, attempt, why):
    ops.lift()
    ops.move(cal_x + 2.0, cal_y + 1.0, z_cal + 60, False, 20)  # planned: XY at the top, then down to the hover
    ops.comment('WARNING: NO TIP DETECTED on the pipette (attempt %d: %s).' % (attempt, why))
    ops.pause('No Tip Detected')


def calibrate_tip(ops, ser, step, baseline):
    """The whole probe step: returns the adjust {x, y}; raises ProbeRejected."""
    if not step.get('enabled'):
        ops.comment('Per-tip calibration DISABLED - nominal wax hole position, no X/Y probe.')
        return {'x': 0.0, 'y': 0.0}
    cal = step['calibrator']
    cal_x, cal_y, z_cal = float(cal['x']), float(cal['y']), float(cal['z'])
    max_adjust = float(step['maxAdjust'])

    geometry = geometry_of(step)

    def once():
        return probe_once(ops, ser, cal_x, cal_y, z_cal, baseline, max_adjust, geometry)

    def until_tip(adj, ok, why, label):
        attempt = 1
        while not ok and 'not reached' in why:
            no_tip_prompt(ops, cal_x, cal_y, z_cal, attempt, why)
            adj, ok, why = once()
            attempt += 1
            if ok:
                ops.comment('Tip calibration OK on hand-inserted tip (attempt %d): adjust x=%s, y=%s' % (attempt, adj['x'], adj['y']))
        return adj, ok, why

    adj, ok, why = once()
    if ok:
        ops.comment('Tip calibration OK: adjust x=%s, y=%s' % (adj['x'], adj['y']))
        return adj
    adj, ok, why = until_tip(adj, ok, why, 'first')
    if ok:
        return adj

    if not step.get('retryWithFreshTip'):
        raise ProbeRejected('Tip calibration REJECTED (%s). Refusing to continue at nominal.' % why)

    ops.comment('Tip calibration REJECTED (%s) - retrying with a fresh tip.' % why)
    if ops.has_tip():
        ops.lift()
        ops.drop_tip()
    ops.lift()
    ops.pick_up_next()
    adj, ok, why = once()
    if ok:
        ops.comment('Tip calibration OK on retry: adjust x=%s, y=%s' % (adj['x'], adj['y']))
        return adj
    adj, ok, why = until_tip(adj, ok, why, 'retry')
    if ok:
        return adj

    raise ProbeRejected(
        'Tip calibration REJECTED twice (%s). Refusing to continue at nominal: '
        'the cart location is taught tip-neutral, so nominal is off the hole, not '
        'merely uncorrected. Check the calibrator fixture, or raise the max tip '
        'adjust for this robot in BIMS if the reading is genuinely normal for it, then re-run.' % why
    )
