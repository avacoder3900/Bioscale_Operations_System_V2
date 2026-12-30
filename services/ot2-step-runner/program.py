"""Step Program: parse and validate the JSON BIMS compiled (STEP-PROGRAM-1).

Mirrors src/lib/step-program/types.ts by hand. The program stays plain dicts
(the shape is the contract); this module only checks it is complete enough to
run, and answers the few questions the runner asks of it.

Python 3.10, standard library only.
"""
import hashlib
import json

SCHEMA = 'bims.step-program/1'

OT2_ONLY = (
    'home', 'lift', 'park', 'move', 'moveToWell', 'pickUpTip', 'dropTip', 'aspirate', 'dispense',
    'dispenseToWell', 'blowOut', 'touchTip', 'probeTip', 'scanBarcode', 'checkCart',
)
ARM_ONLY = ('playArm', 'fire', 'conveyor')
COMMON = ('signal', 'waitFor', 'ifDecision', 'pausePoint', 'note', 'delay', 'cartOutcome')
ALL_TYPES = OT2_ONLY + ARM_ONLY + COMMON

ZONE_NAMES = ('stage', 'calibrator', 'tube', 'tiprack', 'trash', 'scan', 'home', 'open')

# 0.7.0: what a program fills. 'reagent' = Reagent_Filling_GEN7_ArmStage.py (kind 'arm-reagent-line').
FLUIDS = ('wax', 'reagent')

# 0.7.0: the Safe Stop's stand-in well for "the tube the tip last drew from" (types.ts HELD_WELL).
HELD_WELL = 'held'


class ProgramError(ValueError):
    """The program cannot be run as given (short message)."""


def stamp_of(program_json):
    """sha256 hex of the exact programJson bytes (UTF-8), what BIMS stamps."""
    raw = program_json.encode('utf-8') if isinstance(program_json, str) else bytes(program_json)
    return hashlib.sha256(raw).hexdigest()


def verify_stamp(program_json, stamp):
    return isinstance(stamp, str) and stamp_of(program_json) == stamp.strip().lower()


# ── field checks ─────────────────────────────────────────────────────────────

def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and v not in (float('inf'), float('-inf'))


def _need_draw(step, where):
    """0.6.8: real fills only. A liquid step must say draw: true; draw false was the dry rehearsal."""
    _need(step, 'draw', 'bool', where)
    if step['draw'] is not True:
        raise ProgramError('%s: Dry Steps Are Not Supported' % where)


def _need(step, key, kind, where):
    if key not in step:
        raise ProgramError('%s: missing %s' % (where, key))
    v = step[key]
    ok = {
        'num': _num(v),
        'int': isinstance(v, int) and not isinstance(v, bool),
        'str': isinstance(v, str),
        'bool': isinstance(v, bool),
        'list': isinstance(v, list),
        'dict': isinstance(v, dict),
    }[kind]
    if not ok:
        raise ProgramError('%s: %s must be %s' % (where, key, kind))
    return v


def _opt(step, key, kind, where):
    if key in step and step[key] is not None:
        return _need(step, key, kind, where)
    return None


def _point(v, where, name):
    if not isinstance(v, dict) or not all(_num(v.get(a)) for a in ('x', 'y', 'z')):
        raise ProgramError('%s: %s must be a point {x,y,z}' % (where, name))
    return v


def _well(step, where, in_safe):
    """A step's well; 'held' only in the Safe Stop (0.7.0)."""
    w = _need(step, 'well', 'str', where)
    if w == HELD_WELL and not in_safe:
        raise ProgramError("%s: well 'held' is only allowed in the Safe Stop" % where)
    return w


def _probe_geometry(g, where):
    """0.7.0: probeTip.geometry {xStart, yStart, exit}, each {dx, dy} mm from the calibrator."""
    if not isinstance(g, dict):
        raise ProgramError('%s: geometry must be an object' % where)
    for k in ('xStart', 'yStart', 'exit'):
        v = g.get(k)
        if not isinstance(v, dict) or not _num(v.get('dx')) or not _num(v.get('dy')):
            raise ProgramError('%s: geometry.%s must be {dx, dy}' % (where, k))
        if abs(v['dx']) > 20 or abs(v['dy']) > 20:
            raise ProgramError('%s: geometry.%s is more than 20 mm from the calibrator' % (where, k))


def _tube_model(tm, where):
    if not isinstance(tm, dict):
        raise ProgramError('%s is missing' % where)
    if not isinstance(tm.get('well'), str) or not tm['well'] or tm['well'] == HELD_WELL:
        raise ProgramError('%s.well must be a well name' % where)
    for k in ('rimZ', 'bottomZ', 'coverMm', 'maxDepthBelowRim', 'minTipClearance', 'deadVolume'):
        if not _num(tm.get(k)):
            raise ProgramError('%s.%s must be a number' % (where, k))
    table = tm.get('table')
    if not isinstance(table, list) or len(table) < 2 or not all(
            isinstance(r, list) and len(r) == 2 and _num(r[0]) and _num(r[1]) for r in table):
        raise ProgramError('%s.table must list [uL, mm] rows' % where)
    keys = [r[0] for r in table]
    if keys != sorted(keys) or len(set(keys)) != len(keys):
        raise ProgramError('%s.table keys must ascend' % where)
    if tm.get('lookup') not in (None, 'clamped'):
        raise ProgramError("%s.lookup must be 'clamped' when given" % where)
    if tm.get('lookup') == 'clamped' and not tm['rimZ'] > tm['bottomZ']:
        raise ProgramError('%s: rimZ must be above bottomZ' % where)


def _check_step(step, track, where, ids, in_safe=False):
    if not isinstance(step, dict):
        raise ProgramError('%s: step must be an object' % where)
    sid = _need(step, 'id', 'str', where)
    where = '%s (%s)' % (where, sid)
    if sid in ids:
        raise ProgramError('%s: duplicate step id' % where)
    ids.add(sid)
    _need(step, 'label', 'str', where)
    t = _need(step, 'type', 'str', where)
    if t not in ALL_TYPES:
        raise ProgramError('%s: unknown step type %s' % (where, t))
    if track == 'ot2' and t in ARM_ONLY:
        raise ProgramError('%s: %s is not allowed on the OT-2 track' % (where, t))
    if track == 'arm' and t in OT2_ONLY:
        raise ProgramError('%s: %s is not allowed on the arm track' % (where, t))

    if t == 'lift':
        _opt(step, 'toZ', 'num', where)
    elif t == 'park':
        _need(step, 'well', 'str', where)
        _need(step, 'remainder', 'num', where)
    elif t == 'move':
        _point(_need(step, 'to', 'dict', where), where, 'to')
        _need(step, 'direct', 'bool', where)
        _opt(step, 'applyAdjust', 'bool', where)
        sp = _opt(step, 'speed', 'num', where)
        if sp is not None and not (0 < sp <= 400):
            raise ProgramError('%s: speed out of range' % where)
        z = _need(step, 'zone', 'str', where)
        if z not in ZONE_NAMES:
            raise ProgramError('%s: unknown zone %s' % (where, z))
    elif t == 'moveToWell':
        if _need(step, 'labware', 'str', where) not in ('tiprack', 'tuberack'):
            raise ProgramError('%s: labware must be tiprack or tuberack' % where)
        if _well(step, where, in_safe) == HELD_WELL and step['labware'] != 'tuberack':
            raise ProgramError("%s: well 'held' is a tube" % where)
        if _need(step, 'origin', 'str', where) not in ('top', 'bottom'):
            raise ProgramError('%s: origin must be top or bottom' % where)
        _point(_need(step, 'offset', 'dict', where), where, 'offset')
        _opt(step, 'speed', 'num', where)
    elif t == 'pickUpTip':
        _need(step, 'well', 'str', where)
    elif t == 'aspirate':
        _need(step, 'volume', 'num', where)
        _need(step, 'flowRate', 'num', where)
        _need(step, 'well', 'str', where)
        _need_draw(step, where)
        d = step.get('depth')
        if d != 'tubeModel' and not (isinstance(d, dict) and _num(d.get('belowTop'))):
            raise ProgramError("%s: depth must be 'tubeModel' or {belowTop}" % where)
    elif t == 'dispense':
        _need(step, 'volume', 'num', where)
        _need(step, 'flowRate', 'num', where)
        _need_draw(step, where)
        _opt(step, 'hole', 'str', where)
        _opt(step, 'cart', 'int', where)
        if _opt(step, 'source', 'str', where) == HELD_WELL:
            raise ProgramError("%s: source must be a tube well" % where)
    elif t == 'dispenseToWell':
        _need(step, 'volume', 'num', where)
        _need(step, 'flowRate', 'num', where)
        if _need(step, 'labware', 'str', where) != 'tuberack':
            raise ProgramError('%s: labware must be tuberack' % where)
        _need(step, 'well', 'str', where)
        _need_draw(step, where)
        _point(_need(step, 'offset', 'dict', where), where, 'offset')
    elif t == 'blowOut':
        if _need(step, 'labware', 'str', where) != 'tuberack':
            raise ProgramError('%s: labware must be tuberack' % where)
        _well(step, where, in_safe)
        _need(step, 'flowRate', 'num', where)
        _need_draw(step, where)
        # 0.7.0: where the blow-out happens (omitted = the tube top, the wax rule).
        if _opt(step, 'origin', 'str', where) not in (None, 'top', 'bottom'):
            raise ProgramError('%s: origin must be top or bottom' % where)
        if step.get('offset') is not None:
            _point(step['offset'], where, 'offset')
    elif t == 'touchTip':
        _need(step, 'well', 'str', where)
        _need(step, 'vOffset', 'num', where)
        # 0.3.12: optional; the checker's bounds (compile/constants.ts). radius is a fraction of the well radius.
        if 'speed' in step and not (_num(step['speed']) and 1 <= step['speed'] <= 80):
            raise ProgramError('%s: touch tip speed must be 1 to 80 mm/s' % where)
        if 'radius' in step and not (_num(step['radius']) and 0.1 <= step['radius'] <= 1):
            raise ProgramError('%s: touch tip radius must be 0.1 to 1' % where)
    elif t == 'delay':
        if _need(step, 'seconds', 'num', where) < 0:
            raise ProgramError('%s: seconds must be >= 0' % where)
    elif t == 'probeTip':
        _point(_need(step, 'calibrator', 'dict', where), where, 'calibrator')
        _need(step, 'maxAdjust', 'num', where)
        _need(step, 'retryWithFreshTip', 'bool', where)
        _need(step, 'enabled', 'bool', where)
        if step.get('geometry') is not None:
            _probe_geometry(step['geometry'], where)
    elif t == 'scanBarcode':
        _need(step, 'cart', 'int', where)
        if _need(step, 'source', 'str', where) not in ('ot2-scanner', 'arm-chute'):
            raise ProgramError('%s: unknown scan source' % where)
        _need(step, 'timeoutMs', 'num', where)
    elif t == 'checkCart':
        _need(step, 'cart', 'int', where)
        _need(step, 'timeoutMs', 'num', where)
        if _need(step, 'offline', 'str', where) not in ('pause', 'skip'):
            raise ProgramError('%s: offline must be pause or skip' % where)
        if 'prefetch' in step:
            pf = _need(step, 'prefetch', 'dict', where)
            age = pf.get('maxAgeS')
            if not _num(age) or age <= 0:
                raise ProgramError('%s: prefetch.maxAgeS must be a positive number' % where)
    elif t == 'playArm':
        _need(step, 'recording', 'str', where)
        _need(step, 'jsonl', 'str', where)
        for k in ('startPose', 'endPose'):
            pose = _need(step, k, 'list', where)
            if len(pose) < 5 or not all(_num(p) for p in pose):
                raise ProgramError('%s: %s must list the servo goals' % (where, k))
        _need(step, 'arrivalTolerance', 'num', where)
        _need(step, 'hasFires', 'bool', where)
        _opt(step, 'durationS', 'num', where)
    elif t == 'fire':
        if _need(step, 'pin', 'int', where) not in (17, 27):
            raise ProgramError('%s: pin must be 17 or 27' % where)
        _need(step, 'ms', 'num', where)
    elif t == 'conveyor':
        _need(step, 'ms', 'num', where)
    elif t in ('signal', 'waitFor'):
        _need(step, 'name', 'str', where)
        if t == 'waitFor':
            _opt(step, 'timeoutS', 'num', where)
    elif t == 'ifDecision':
        _need(step, 'cart', 'int', where)
        for branch in ('fill', 'skip'):
            for i, s in enumerate(_need(step, branch, 'list', where)):
                _check_step(s, track, '%s.%s[%d]' % (where, branch, i), ids, in_safe)
    elif t == 'pausePoint':
        _need(step, 'message', 'str', where)
    elif t == 'note':
        _need(step, 'text', 'str', where)
    elif t == 'cartOutcome':
        _need(step, 'cart', 'int', where)
        if _need(step, 'outcome', 'str', where) not in ('filled', 'skipped'):
            raise ProgramError('%s: outcome must be filled or skipped' % where)


def validate(program):
    """Raise ProgramError when the program cannot be run. Returns the program."""
    if not isinstance(program, dict):
        raise ProgramError('Program is not an object')
    if program.get('schema') != SCHEMA:
        raise ProgramError('Unknown Program Schema')
    for key in ('meta', 'robot', 'setup', 'tracks', 'runner'):
        if not isinstance(program.get(key), dict):
            raise ProgramError('Program has no %s' % key)
    # 0.6.8: real fills only (2026-12-07). A program compiled for the old dry rehearsal is
    # refused here, before preflight, so nothing moves.
    if program['meta'].get('fluid') == 'dry':
        raise ProgramError('Dry Runs Are Not Supported')
    # 0.7.0: wax or reagent; anything else is a program this runner does not know.
    if program['meta'].get('fluid') not in FLUIDS:
        raise ProgramError('Unknown Fluid')
    setup = program['setup']
    pip = setup.get('pipette')
    if not isinstance(pip, dict) or pip.get('mount') not in ('left', 'right') or not isinstance(pip.get('name'), str):
        raise ProgramError('setup.pipette is incomplete')
    labware = setup.get('labware')
    if not isinstance(labware, list):
        raise ProgramError('setup.labware must be a list')
    roles = set()
    for lw in labware:
        if not isinstance(lw, dict) or lw.get('role') not in ('tiprack', 'tuberack'):
            raise ProgramError('setup.labware: unknown role')
        if not isinstance(lw.get('slot'), str) or not isinstance(lw.get('loadName'), str):
            raise ProgramError('setup.labware: slot and loadName are required')
        if not isinstance(lw.get('definition'), dict):
            raise ProgramError('setup.labware: %s has no definition' % lw.get('role'))
        _point(lw.get('offset'), 'setup.labware', 'offset')
        roles.add(lw['role'])
    if roles != {'tiprack', 'tuberack'}:
        raise ProgramError('setup.labware needs a tiprack and a tuberack')
    for k in ('maxPerAspiration', 'tipCapacity', 'sourceVolume'):
        if not _num(setup.get(k)):
            raise ProgramError('setup.%s must be a number' % k)
    for k in ('firstTipIndex', 'tipsInRack'):
        if not isinstance(setup.get(k), int) or isinstance(setup.get(k), bool):
            raise ProgramError('setup.%s must be an integer' % k)
    for k in ('tipIndexExact', 'tiprackRefilled'):
        if not isinstance(setup.get(k), bool):
            raise ProgramError('setup.%s must be true or false' % k)
    _tube_model(setup.get('tubeModel'), 'setup.tubeModel')
    # 0.7.0 (reagent): one model per tube, and each tube's starting contents.
    models = setup.get('tubeModels')
    if models is not None:
        if not isinstance(models, list) or not models:
            raise ProgramError('setup.tubeModels must list the tubes')
        wells = []
        for i, m in enumerate(models):
            _tube_model(m, 'setup.tubeModels[%d]' % i)
            wells.append(m['well'])
        if len(set(wells)) != len(wells):
            raise ProgramError('setup.tubeModels lists a tube twice')
        if setup['tubeModel']['well'] not in wells:
            raise ProgramError('setup.tubeModel must be one of setup.tubeModels')
        vols = setup.get('sourceVolumes')
        if not isinstance(vols, dict) or sorted(vols) != sorted(wells) or not all(_num(v) for v in vols.values()):
            raise ProgramError('setup.sourceVolumes must give every tube a volume')
    elif setup.get('sourceVolumes') is not None:
        raise ProgramError('setup.sourceVolumes needs setup.tubeModels')
    if setup.get('tipTracker') not in (None, 'reagent'):
        raise ProgramError("setup.tipTracker must be 'reagent' when given")

    zones = program.get('zones')
    if not isinstance(zones, list):
        raise ProgramError('Program has no zones')
    for z in zones:
        if not isinstance(z, dict) or z.get('name') not in ZONE_NAMES:
            raise ProgramError('zones: unknown zone')
        _point(z.get('min'), 'zones', 'min')
        _point(z.get('max'), 'zones', 'max')
    if not _num(program.get('liftedZ')):
        raise ProgramError('liftedZ must be a number')
    if 'safeTravelMinY' in program and not _num(program.get('safeTravelMinY')):
        raise ProgramError('safeTravelMinY must be a number')

    runner = program['runner']
    la = runner.get('lookahead')
    if not isinstance(la, int) or isinstance(la, bool) or not (1 <= la <= 8):
        raise ProgramError('runner.lookahead must be 1..8')
    if not isinstance(runner.get('armPiUrl'), str) or not runner['armPiUrl'].startswith('http'):
        raise ProgramError('runner.armPiUrl must be http')
    if not _num(runner.get('armLinkLostMs')) or runner['armLinkLostMs'] < 500:
        raise ProgramError('runner.armLinkLostMs must be >= 500')

    ids = set()
    tracks = program['tracks']
    for track in ('ot2', 'arm'):
        steps = tracks.get(track)
        if not isinstance(steps, list):
            raise ProgramError('tracks.%s must be a list' % track)
        for i, s in enumerate(steps):
            _check_step(s, track, 'tracks.%s[%d]' % (track, i), ids)
    safe = program.get('safeStop')
    if not isinstance(safe, list):
        raise ProgramError('safeStop must be a list')
    safe_ids = set()
    for i, s in enumerate(safe):
        _check_step(s, 'ot2', 'safeStop[%d]' % i, safe_ids, True)
        if s['type'] not in ('lift', 'moveToWell', 'blowOut', 'dropTip', 'home', 'note'):
            raise ProgramError('safeStop[%d]: %s is not allowed in a Safe Stop' % (i, s['type']))
    return program


def parse(program_json):
    """programJson text → validated program dict."""
    try:
        program = json.loads(program_json)
    except Exception:
        raise ProgramError('Program Is Not JSON')
    return validate(program)


# ── questions the runner asks ────────────────────────────────────────────────

def walk(steps):
    """Every step, depth first, both branches of every ifDecision."""
    for s in steps:
        yield s
        if s.get('type') == 'ifDecision':
            for b in ('fill', 'skip'):
                for inner in walk(s.get(b) or []):
                    yield inner


def all_steps(program):
    out = []
    for track in ('ot2', 'arm'):
        out.extend(walk(program['tracks'][track]))
    return out


def plays(program):
    return [s for s in all_steps(program) if s['type'] == 'playArm']


def first_play(program):
    for s in walk(program['tracks']['arm']):
        if s['type'] == 'playArm':
            return s
    return None


def any_fires(program):
    return any(s['type'] in ('fire',) for s in all_steps(program)) or any(p.get('hasFires') for p in plays(program))


def scan_sources(program):
    return set(s['source'] for s in all_steps(program) if s['type'] == 'scanBarcode')


def probe_enabled(program):
    return any(s['type'] == 'probeTip' and s.get('enabled') for s in all_steps(program))


def tube_models(program):
    """0.7.0: every tube model by well (a wax program has one, setup.tubeModel)."""
    setup = program['setup']
    models = setup.get('tubeModels') or [setup['tubeModel']]
    return dict((m['well'], m) for m in models)


def source_volumes(program):
    """0.7.0: each tube's starting contents by well (wax: the one tube, setup.sourceVolume)."""
    setup = program['setup']
    vols = setup.get('sourceVolumes')
    if vols:
        return dict((w, float(v)) for w, v in vols.items())
    return {setup['tubeModel']['well']: float(setup['sourceVolume'])}


def labware(program, role):
    for lw in program['setup']['labware']:
        if lw['role'] == role:
            return lw
    raise ProgramError('No %s in setup.labware' % role)
