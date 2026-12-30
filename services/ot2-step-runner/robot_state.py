"""What this runner knew about the OT-2 when its last Step Program run ended (0.3.12).

<DATA_DIR>/ot2-step-runner-robot.json, rewritten atomically at every run end:
  {runId, startedAt, endedAt, endState, reason, clean, tipDropped, position, probeAdjust, pipette,
   probeAdjusts (0.7.0: {pipetteName: adjust}, each pipette's last real probe)}

Setup reads it to decide whether the full home and the leftover-tip clear can be skipped
(decide()): only when the last run ended clean (completed, its tip dropped) and nothing has
touched the robot since. Any check that fails or cannot be made means home and clear.
"""
import json
import os

STATE_FILE = 'ot2-step-runner-robot.json'
POSITION_TOL_MM = 0.5
PROBE_TOL_MM = 1.0
# x/y gantry and the two Z mounts: a disengaged one may have been pushed by hand.
# Names as B07's robot server reports them (GET /motors/engaged, checked 2026-12-08):
# x, y, z_l, z_r (plungers p_l, p_r are not checked).
GANTRY_MOTORS = ('x', 'y', 'z_l', 'z_r')


def path_in(data_dir):
    return os.path.join(data_dir, STATE_FILE)


def load(path):
    if not path:
        return None
    try:
        with open(path, 'r') as f:
            s = json.load(f)
        return s if isinstance(s, dict) else None
    except Exception:
        return None


def save(path, state):
    """Write + rename, so a power cut leaves the old file or the new one, never half of one."""
    if not path:
        return False
    tmp = path + '.tmp'
    try:
        d = os.path.dirname(path)
        if d:
            os.makedirs(d, exist_ok=True)
        with open(tmp, 'w') as f:
            json.dump(state, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        return True
    except Exception:
        return False


def _ts(s):
    from robot import _iso
    return _iso(s)


def _point(p):
    if not isinstance(p, dict):
        return None
    try:
        return {a: float(p[a]) for a in ('x', 'y', 'z')}
    except (KeyError, TypeError, ValueError):
        return None


def unclean_reason(last):
    """None when the last run ended clean, else why not (Title Case)."""
    if not isinstance(last, dict):
        return 'No Robot State'
    if last.get('clean') and last.get('endState') == 'completed' and last.get('tipDropped'):
        return None
    end = last.get('endState')
    if end == 'stopped':
        return 'Last Run Stopped'
    if end == 'failed':
        return 'Last Run Recovered' if last.get('reason') == 'Recover' else 'Last Run Failed'
    if end == 'completed':
        return 'Last Run Kept Its Tip'
    return 'Last Run Did Not End'


def decide(last, pipette, robot_used, read_latest_run, read_motors, read_position):
    """(reason, position): reason None means the home and the tip clear can be skipped.

    last           the state file (load())
    pipette        {'name', 'mount'} this run loads
    robot_used     True when preflight ended someone else's open maintenance run
    read_*         callables, called in this order and only while every check so far passed;
                   any exception counts as the check failing
    position       the gantry position read (only when it was read)
    """
    why = unclean_reason(last)
    if why:
        return why, None
    lp = last.get('pipette') or {}
    if pipette and (lp.get('name') != pipette.get('name') or lp.get('mount') != pipette.get('mount')):
        return 'Pipette Changed', None
    if robot_used:
        return 'Robot Used Since Last Run', None
    since = last.get('startedAt') or last.get('endedAt')
    try:
        run = read_latest_run()
        if run is not None:
            if not since or not run.get('createdAt') or _ts(run['createdAt']) >= _ts(since):
                return 'Protocol Run Since Last Run', None
    except Exception:
        return 'Protocol Runs Unreadable', None
    try:
        motors = read_motors()
        if not isinstance(motors, dict) or any(motors.get(m) is not True for m in GANTRY_MOTORS):
            return 'Motors Disengaged', None
    except Exception:
        return 'Motors Unreadable', None
    try:
        pos = _point(read_position())
    except Exception:
        pos = None
    if pos is None:
        return 'Position Unknown', None
    saved = _point(last.get('position'))
    if saved is None:
        return 'No Saved Position', pos
    off = max(abs(pos[a] - saved[a]) for a in ('x', 'y', 'z'))
    if off > POSITION_TOL_MM:
        return 'Gantry Moved Since Last Run', pos
    return None, pos


def last_probe_adjust(last, pipette_name=None):
    """0.7.0: the last real probe adjust of this pipette, or None. probeAdjust belongs to the
    state's own pipette (a file that names none counts for any); another pipette's comes from
    probeAdjusts, which keeps one per pipette name."""
    last = last or {}
    lp = (last.get('pipette') or {}).get('name')
    if not pipette_name or not lp or lp == pipette_name:
        return last.get('probeAdjust')
    per = last.get('probeAdjusts')
    return per.get(pipette_name) if isinstance(per, dict) else None


def probe_adjusts_after(last, pipette_name, adjust):
    """0.7.0: the probeAdjusts map to save: the last one's, with this pipette's real adjust in
    (None = a stood-in or no reading: keep what it was)."""
    last = last or {}
    per = dict(last.get('probeAdjusts') or {}) if isinstance(last.get('probeAdjusts'), dict) else {}
    lp = (last.get('pipette') or {}).get('name')
    if lp and lp not in per and isinstance(last.get('probeAdjust'), dict):
        per[lp] = last['probeAdjust']
    if pipette_name and isinstance(adjust, dict):
        per[pipette_name] = adjust
    return per


def probe_off_mm(adjust, last, pipette_name=None):
    """How far this probe's x/y adjust is from the last clean run's, or None when there is none."""
    prev = last_probe_adjust(last, pipette_name)
    if not isinstance(adjust, dict) or not isinstance(prev, dict):
        return None
    try:
        return max(abs(float(adjust['x']) - float(prev['x'])), abs(float(adjust['y']) - float(prev['y'])))
    except (KeyError, TypeError, ValueError):
        return None
