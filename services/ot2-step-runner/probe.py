"""probeTip: pick_up_and_calibrate_tip(pick_up=False) from
protocols/Wax_Filling_GEN7_ArmStage.py, every branch kept (spec §6.4).

The motion goes through `ops`, which the executor supplies:
  ops.lift()                                  Z-only home (the .py's lift())
  ops.move(x, y, z, direct, speed)            moveToCoordinates (speed None = omitted)
  ops.pause(reason)                           hold until Resume (raises on Stop)
  ops.has_tip() / ops.drop_tip() / ops.pick_up_next()
  ops.comment(text)                           a note in the journal
`ser` is the calibrator's serial port (write/flush/read/timeout).
"""
from calibrator import serial_write_with_retry


class ProbeRejected(RuntimeError):
    """Rejected twice (or once with no fresh-tip retry): the run fails with this message."""


def probe_once(ops, ser, cal_x, cal_y, z_cal, baseline, max_adjust):
    """_probe_once: (adj, ok, why)."""
    ops.lift()  # from the tip rack / the hover / the cart: XY at the top, then down onto the calibrator
    ops.move(cal_x, cal_y, z_cal, False, None)

    x_pos = cal_x - 0.6
    y_pos = cal_y - 6.5
    ops.move(x_pos, y_pos, z_cal, True, 20)
    limit_reached = False
    shift = 0.1
    try:
        serial_write_with_retry(ser, b'X')
    except Exception as e:
        ops.comment('Error writing to serial during X calibration: %s' % e)
        return {'x': 0.0, 'y': 0.0}, False, 'serial write failed (X)'

    while not limit_reached:
        ops.move(x_pos - shift, y_pos, z_cal, True, 5)
        shift += 0.1
        if shift > 5:
            break
        original_timeout = ser.timeout
        ser.timeout = 0.01
        try:
            response = ser.read(1)
            limit_reached = response == b'X'
        finally:
            ser.timeout = original_timeout
    x_ok = limit_reached
    x_offset = round(baseline[0] - shift, 1)

    y_offset = 0.0
    y_ok = False
    if x_ok:
        x_pos = cal_x + 8.829
        y_pos = cal_y - 7.5
        ops.move(x_pos, y_pos, z_cal, True, 20)
        limit_reached = False
        shift = 0.1
        try:
            serial_write_with_retry(ser, b'Y')
        except Exception as e:
            ops.comment('Error writing to serial during Y calibration: %s' % e)
            return {'x': x_offset, 'y': 0.0}, False, 'serial write failed (Y)'

        while not limit_reached:
            ops.move(x_pos, y_pos - shift, z_cal, True, 5)
            shift += 0.1
            if shift > 5:
                break
            original_timeout = ser.timeout
            ser.timeout = 0.01
            try:
                response = ser.read(1)
                limit_reached = response == b'Y'
            finally:
                ser.timeout = original_timeout
        y_ok = limit_reached
        y_offset = round(baseline[1] - shift, 1)

    ops.move(cal_x + 2.0, cal_y + 1.0, z_cal, True, 20)
    ops.move(cal_x + 2.0, cal_y + 1.0, z_cal + 20, True, 20)
    ops.lift()  # back to the top: the next stop is the tube, the cart or the trash

    adj = {'x': x_offset, 'y': y_offset}
    if not x_ok:
        return adj, False, 'X limit switch not reached within 5mm'
    if not y_ok:
        return adj, False, 'Y limit switch not reached within 5mm'
    if abs(x_offset) > max_adjust or abs(y_offset) > max_adjust:
        return adj, False, 'adjust (%s, %s) exceeds max_tip_adjust %smm' % (x_offset, y_offset, max_adjust)
    return adj, True, ''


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

    def once():
        return probe_once(ops, ser, cal_x, cal_y, z_cal, baseline, max_adjust)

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
