"""The reagent golden (STEP-PROGRAM-1 §14.24): run the fill logic of
protocols/Reagent_Filling_GEN7_ArmStage.py, unchanged, against a fake
Opentrons context and record the protocol-engine commands it would send.

No reagent arm loop has been run on a robot yet, so there is no recorded run
to compare with (the wax golden uses three). This harness is the next best
thing: the .py's own run() drives the fake, so every motion, volume, flow
rate and tip choice is the .py's, not a re-implementation of it.

The fake maps each Python API call to the engine command Opentrons 8.7 sends
for it at API 2.19 (the shapes seen in the wax recordings,
src/lib/step-program/__fixtures__/golden-*.json):
    lift()                       home {axes: [leftZ]}
    move_to(deck point)          moveToCoordinates {coordinates, forceDirect, speed?}
    move_to(well.top())          moveToWell {wellName, wellLocation}
    aspirate(v, loc)             aspirate {wellName, wellLocation, volume, flowRate}
    touch_tip()                  touchTip {wellName, wellLocation top -1, radius 1, speed 60}
    dispense(v, loc, rate)       dispense {..., flowRate 92.86 * rate}
    dispense(v, rate)            dispenseInPlace {volume, flowRate}
    blow_out(loc)                blowout {wellName, wellLocation, flowRate}
    pick_up_tip()                pickUpTip {wellName, wellLocation top 0}
    drop_tip()                   moveToAddressableAreaForDropTip + dropTipInPlace
    delay(s) / pause / comment   waitForDuration / waitForResume / comment
p300 GEN2 flow rates at API 2.19: 92.86 uL/s aspirate, dispense and blow-out
(shared-data pipette/definitions/2/liquid/single_channel/p300/default/2_0.json).

The calibrator is a fake serial port: the baseline reply, then the limit
switch trips on the n-th read of a sweep (the scenario's xSteps / ySteps;
None = never). The arm loop's instructions are scripted: scan, then fill or
skip, per cart, then end.

    python -I protocols/tests/reagent_golden.py           # check the fixtures are current
    python -I protocols/tests/reagent_golden.py --write   # regenerate them
"""
import importlib.util
import json
import math
import os
import shutil
import sys
import tempfile
import types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(ROOT)
FIXTURES = os.path.join(REPO, 'src', 'lib', 'step-program', '__fixtures__')
LABWARE = os.path.join(FIXTURES, 'reagent-labware-2026-07-29.json')

P300_FLOW = 92.86
TOUCH_TIP = {'radius': 1.0, 'speed': 60.0, 'v_offset': -1.0}

# The robot this golden stands in for: the newest wax recording's calibrator
# and taught points (golden-2ed9b6e5, B07), z_cal the reagent .py's 40.8.
WAX_CART = (199.181, 226.647, 84.8, 90.0)
BASE_RTP = {
    'arm_scan_x': 220.181, 'arm_scan_y': 248.047, 'arm_scan_z': 167.75,
    'cal_x': 59.0, 'cal_y': 204.0, 'z_cal': 40.8, 'max_tip_adjust': 10.0, 'min_tip_clearance': 1.5,
    'bims_native': True, 'use_tip_calibration': True, 'run_calibration_check': False,
}

SCENARIOS = {
    'fill-skip-fill': {
        'about': '3 carts, fill / skip / fill, all rows and reagents, a V3 well correction.',
        'rtp': {'cartridges': 3, 'dispense_depth': -2.0, 'hole_11_dx': 0.3, 'hole_11_dy': -0.2, 'hole_11_dz': 0.1},
        'decisions': {1: 'fill', 2: 'skip', 3: 'fill'},
        'baseline': (-4.5, 1.2),
        'probes': [(17, 22)],
        'tracker': 12,
    },
    'channels-retry-skip': {
        'about': '2 carts, fill / skip, channels C and A only, dispense depth -1.5; the first tip is rejected (adjust over the limit) and the next one probed.',
        'rtp': {'cartridges': 2, 'dispense_depth': -1.5, 'row_pattern_1': False},
        'decisions': {1: 'fill', 2: 'skip'},
        'baseline': (-6.0, 1.2),
        'probes': [(45, 20), (17, 22)],
        'tracker': 30,
    },
}


def barcode(i):
    return '00000000-0000-4000-8000-%012d' % i


# ── stubs ────────────────────────────────────────────────────────────────────

class Point:
    def __init__(self, x=0.0, y=0.0, z=0.0):
        self.x, self.y, self.z = x, y, z


class Location:
    def __init__(self, point, labware):
        self.point, self.labware = point, labware


class HomeParams:
    def __init__(self, axes):
        self.axes = axes


class MotorAxis:
    LEFT_Z = 'leftZ'
    RIGHT_Z = 'rightZ'


def _stub(name, **attrs):
    m = types.ModuleType(name)
    for k, v in attrs.items():
        setattr(m, k, v)
    sys.modules[name] = m
    return m


def load_protocol():
    _stub('serial', Serial=object, SerialException=Exception)
    ot = _stub('opentrons')
    _stub('opentrons.protocol_api', Parameters=object, ProtocolContext=object, OFF_DECK=object())
    _stub('opentrons.types', Location=Location, Point=Point)
    pe = _stub('opentrons.protocol_engine')
    _stub('opentrons.protocol_engine.commands', HomeParams=HomeParams)
    _stub('opentrons.protocol_engine.types', MotorAxis=MotorAxis)
    pe.commands = sys.modules['opentrons.protocol_engine.commands']
    pe.types = sys.modules['opentrons.protocol_engine.types']
    ot.protocol_api = sys.modules['opentrons.protocol_api']
    ot.types = sys.modules['opentrons.types']
    ot.protocol_engine = pe
    spec = importlib.util.spec_from_file_location('reagent_golden_py', os.path.join(ROOT, 'Reagent_Filling_GEN7_ArmStage.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Recorder:
    def __init__(self):
        self.commands = []

    def add(self, commandType, **params):
        self.commands.append({'seq': len(self.commands) + 1, 'commandType': commandType, 'params': params})


def loc_json(origin, z):
    return {'origin': origin, 'offset': {'x': 0, 'y': 0, 'z': z}}


class Well:
    def __init__(self, labware, name):
        self.labware, self.well_name = labware, name

    def top(self, z=0.0):
        return WellLoc(self, 'top', z)

    def bottom(self, z=0.0):
        return WellLoc(self, 'bottom', z)


class WellLoc:
    def __init__(self, well, origin, z):
        self.well, self.origin, self.z = well, origin, z
        self.labware = well.labware


class Labware:
    def __init__(self, load_name, definition):
        self.load_name = load_name
        self.definition = definition
        self._wells = [Well(self, n) for col in definition['ordering'] for n in col]
        self._by = {w.well_name: w for w in self._wells}
        self.tip_length = definition['parameters'].get('tipLength')
        self.offset = (0.0, 0.0, 0.0)

    def wells(self):
        return list(self._wells)

    def __getitem__(self, name):
        return self._by[name]

    def set_offset(self, x, y, z):
        self.offset = (x, y, z)


class Pipette:
    def __init__(self, rec, mount, tiprack):
        self.rec, self.mount, self.tiprack = rec, mount, tiprack
        self.has_tip = False
        self.current_volume = 0.0
        self._well = None
        self._next = 0
        self._starting = None
        client = types.SimpleNamespace(execute_command=self._execute)
        self._core = types.SimpleNamespace(_engine_client=client)

    def _execute(self, params, annotations=None):
        self.rec.add('home', axes=list(params.axes))

    @property
    def starting_tip(self):
        return self._starting

    @starting_tip.setter
    def starting_tip(self, well):
        self._starting = well
        self._next = self.tiprack.wells().index(well)

    def move_to(self, loc, force_direct=False, speed=None, **_):
        if isinstance(loc, WellLoc):
            self._well = loc.well
            self.rec.add('moveToWell', forceDirect=bool(force_direct), wellName=loc.well.well_name, wellLocation=loc_json(loc.origin, loc.z))
            return
        p = {'forceDirect': bool(force_direct), 'coordinates': {'x': loc.point.x, 'y': loc.point.y, 'z': loc.point.z}}
        if speed is not None:
            p['speed'] = speed
        self._well = None
        self.rec.add('moveToCoordinates', **p)

    def aspirate(self, volume, loc):
        self._well = loc.well
        self.current_volume += volume
        self.rec.add('aspirate', wellName=loc.well.well_name, wellLocation=loc_json(loc.origin, loc.z), volume=volume, flowRate=P300_FLOW)

    def touch_tip(self):
        self.rec.add('touchTip', wellName=self._well.well_name, wellLocation=loc_json('top', TOUCH_TIP['v_offset']),
                     radius=TOUCH_TIP['radius'], speed=TOUCH_TIP['speed'])

    def dispense(self, volume, location=None, rate=1.0):
        self.current_volume -= volume
        if location is None:
            self.rec.add('dispenseInPlace', volume=volume, flowRate=P300_FLOW * rate)
        else:
            self._well = location.well
            self.rec.add('dispense', wellName=location.well.well_name, wellLocation=loc_json(location.origin, location.z),
                         volume=volume, flowRate=P300_FLOW * rate)

    def blow_out(self, location):
        self._well = location.well
        self.current_volume = 0.0
        self.rec.add('blowout', wellName=location.well.well_name, wellLocation=loc_json(location.origin, location.z), flowRate=P300_FLOW)

    def pick_up_tip(self):
        well = self.tiprack.wells()[self._next]
        self._next += 1
        self.has_tip = True
        self.rec.add('pickUpTip', wellName=well.well_name, wellLocation=loc_json('top', 0))

    def drop_tip(self):
        self.rec.add('moveToAddressableAreaForDropTip', forceDirect=False, addressableAreaName='fixedTrash',
                     offset={'x': 0, 'y': 0, 'z': 0}, alternateDropLocation=True, ignoreTipConfiguration=True)
        self.rec.add('dropTipInPlace')
        self.has_tip = False
        self.current_volume = 0.0


class Context:
    def __init__(self, rec, params, labware):
        self.rec, self.params, self._labware = rec, params, labware
        self.pipette = None

    def is_simulating(self):
        return False

    def comment(self, msg):
        self.rec.add('comment', message=msg)

    def pause(self, msg):
        self.rec.add('waitForResume', message=msg)

    def delay(self, seconds=0, **_):
        self.rec.add('waitForDuration', seconds=seconds)

    def home(self):
        self.rec.add('home')

    def load_labware(self, load_name, slot):
        lw = self._labware[str(slot)]
        assert lw.load_name == load_name, (slot, load_name, lw.load_name)
        return lw

    def load_instrument(self, name, mount, tip_racks):
        assert name == 'p300_single_gen2', name
        self.pipette = Pipette(self.rec, mount, tip_racks[0])
        return self.pipette


class Calibrator:
    """The tip calibrator: 'C' reads the baseline; after 'X' / 'Y' the switch
    trips on the n-th one-byte read of the sweep (None = never)."""

    def __init__(self, baseline, probes):
        self.baseline, self.probes = baseline, list(probes)
        self.probe_i = -1
        self.axis, self.reads = None, 0
        self.is_open, self.timeout = True, 0.5

    def write(self, data):
        if data == b'X':
            self.probe_i += 1
        if data in (b'X', b'Y'):
            self.axis, self.reads = data, 0

    def flush(self):
        pass

    def reset_input_buffer(self):
        pass

    def readline(self):
        return ('%s:%s\n' % self.baseline).encode()

    def read(self, n):
        self.reads += 1
        steps = self.probes[min(self.probe_i, len(self.probes) - 1)][0 if self.axis == b'X' else 1]
        return self.axis if steps is not None and self.reads == steps else b''

    def close(self):
        self.is_open = False


class Loop:
    """Scripted arm-loop instructions: per cart scan, then fill or skip; then end."""

    def __init__(self, decisions):
        self.queue = []
        for i in sorted(decisions):
            self.queue.append({'action': 'scan', 'cart': i})
            self.queue.append({'action': decisions[i], 'cart': i, 'barcode': barcode(i)})
        self.queue.append({'action': 'end', 'cart': max(decisions)})

    def start(self):
        pass

    def announce(self, kind, cart=None):
        pass

    def next(self, *a, **k):
        return self.queue.pop(0) if self.queue else None


def rtp_defaults(mod):
    class Params:
        def __init__(self):
            self.by_name = {}

        def _add(self, **kw):
            self.by_name[kw['variable_name']] = kw['default']

        add_int = add_float = add_bool = add_str = _add

    p = Params()
    mod.add_parameters(p)
    return p.by_name


def reagent_cart(mod):
    x, y, z, rot = WAX_CART
    th = math.radians(rot)
    dx, dy = mod.REAGENT_FROM_WAX
    return round(x + dx * math.cos(th) - dy * math.sin(th), 3), round(y + dx * math.sin(th) + dy * math.cos(th), 3), z, rot


def run_scenario(mod, name, sc, labware_json):
    rtp = rtp_defaults(mod)
    cx, cy, cz, rot = reagent_cart(mod)
    rtp.update(BASE_RTP)
    rtp.update({'arm_cart_x': cx, 'arm_cart_y': cy, 'arm_cart_z': cz, 'arm_cart_rotation_deg': rot})
    rtp.update(sc['rtp'])
    rec = Recorder()
    labware = {
        '10': Labware(labware_json['tuberack']['loadName'], labware_json['tuberack']['definition']),
        '11': Labware(labware_json['tiprack']['loadName'], labware_json['tiprack']['definition']),
    }
    ctx = Context(rec, types.SimpleNamespace(**rtp), labware)
    tmp = tempfile.mkdtemp(prefix='reagent-golden-')
    real_open = open

    def data_open(path, *a, **k):
        if isinstance(path, str) and path.startswith('/data/'):
            path = os.path.join(tmp, os.path.basename(path))
        return real_open(path, *a, **k)

    with real_open(os.path.join(tmp, 'tip_tracker_reagent_golden.json'), 'w') as f:
        json.dump({'next_tip_index': sc['tracker'], 'hostname': 'golden'}, f)
    cal = Calibrator(sc['baseline'], sc['probes'])
    mod.open = data_open
    mod.serial = types.SimpleNamespace(Serial=lambda **k: cal, SerialException=Exception)
    mod.glob = types.SimpleNamespace(glob=lambda pattern: ['/dev/ttyACM0'])
    mod.time = types.SimpleNamespace(sleep=lambda s: None, time=lambda: 0.0)
    mod.ArmLoopInstructions = lambda **k: Loop(sc['decisions'])
    socket_mod = sys.modules.get('socket') or __import__('socket')
    real_host = socket_mod.gethostname
    socket_mod.gethostname = lambda: 'golden'
    try:
        mod.run(ctx)
    finally:
        socket_mod.gethostname = real_host
        shutil.rmtree(tmp, ignore_errors=True)
    adjusts = [c['params']['message'] for c in rec.commands if c['commandType'] == 'comment' and 'Tip calibration OK' in c['params']['message']]
    return {
        'name': name,
        'about': sc['about'],
        'note': 'Generated by protocols/tests/reagent_golden.py from Reagent_Filling_GEN7_ArmStage.py run against a fake context (no reagent arm loop recorded yet).',
        'runTimeParameters': rtp,
        'decisions': {str(k): v for k, v in sc['decisions'].items()},
        'barcodes': {str(k): barcode(k) for k in sc['decisions']},
        'probe': {'baseline': {'x': sc['baseline'][0], 'y': sc['baseline'][1]},
                  'scenario': [{'xSteps': x, 'ySteps': y} for x, y in sc['probes']], 'accepted': adjusts},
        'trackerTipIndex': sc['tracker'],
        'labware': [{'slot': '10', 'loadName': labware['10'].load_name}, {'slot': '11', 'loadName': labware['11'].load_name}],
        'commands': rec.commands,
    }


def fixture_path(name):
    return os.path.join(FIXTURES, 'reagent-golden-%s.json' % name)


def main(argv):
    write = '--write' in argv
    with open(LABWARE, encoding='utf-8') as f:
        labware_json = json.load(f)
    stale = []
    for name, sc in SCENARIOS.items():
        mod = load_protocol()
        out = json.dumps(run_scenario(mod, name, sc, labware_json), indent='\t') + '\n'
        path = fixture_path(name)
        if write:
            with open(path, 'w', encoding='utf-8', newline='\n') as f:
                f.write(out)
            print('wrote', os.path.relpath(path, REPO))
            continue
        try:
            with open(path, encoding='utf-8') as f:
                same = json.loads(f.read()) == json.loads(out)
        except FileNotFoundError:
            same = False
        if not same:
            stale.append(os.path.relpath(path, REPO))
    if stale:
        print('STALE (the .py changed; rerun with --write and re-check the TS golden):', ', '.join(stale))
        return 1
    if not write:
        print('ok: reagent golden fixtures match Reagent_Filling_GEN7_ArmStage.py')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
