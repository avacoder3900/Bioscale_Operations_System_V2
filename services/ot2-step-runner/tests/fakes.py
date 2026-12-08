"""Fakes for the runner tests: robot server, arm Pi, bridge scan, BIMS and the
calibrator's serial port, all behind one injected `http` callable. Nothing
here opens a socket or a serial port."""
import base64
import hashlib
import hmac
import itertools
import json
import os
import sys
import threading
import urllib.parse
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import deck  # noqa: E402
from http_util import HttpResponse, LinkError  # noqa: E402

ROBOT_URL = 'http://robot.test:31950'
HOME_POS = {'x': 418.0, 'y': 353.0, 'z': 218.0}
RUN_GONE = {'errors': [{'id': 'MaintenanceRunNotFound', 'title': 'Maintenance Run Not Found',
                        'detail': 'Maintenance run not found', 'errorCode': '4000'}]}
ARM_URL = 'http://169.254.42.1:8000'
BRIDGE_URL = 'http://127.0.0.1:31960'
BIMS_URL = 'http://bims.test'


def _resp(status, body=None, headers=None):
    return HttpResponse(status, headers or {}, body, json.dumps(body).encode() if body is not None else b'')


class Router(object):
    """http(method, url, body, headers, timeout) → the fake that owns the URL's origin."""

    def __init__(self, **fakes):
        self.fakes = {}
        self.lock = threading.Lock()
        for origin, fake in fakes.items():
            self.fakes[origin] = fake

    def add(self, origin, fake):
        self.fakes[origin] = fake

    def __call__(self, method, url, body=None, headers=None, timeout=5.0):
        u = urllib.parse.urlsplit(url)
        origin = '%s://%s' % (u.scheme, u.netloc)
        fake = self.fakes.get(origin)
        if fake is None or getattr(fake, 'down', False):
            raise LinkError('%s %s: connection refused' % (method, url))
        query = dict(urllib.parse.parse_qsl(u.query))
        # JSON round trip: the fake sees exactly what went on the wire.
        wire = json.loads(json.dumps(body)) if body is not None else None
        return fake.handle(method, u.path, query, wire, dict((k.lower(), v) for k, v in (headers or {}).items()))


# ── robot server ─────────────────────────────────────────────────────────────

class FakeRobot(object):
    def __init__(self):
        self.lock = threading.Lock()
        self.run_id = None
        self.commands = []          # [{commandType, params, id, status}]
        self.requests = []
        self.definitions = {}
        self.offsets = {}
        self.labware = {}           # labwareId -> {slot, uri, definition}
        self.protocol_runs = []
        self.foreign_run = None
        self.foreign_commands = []        # 0.3.8: commands of the left-open run
        self.foreign_busy_reads = 0       # reads before a running foreign command finishes
        self.foreign_busy_forever = False
        self.foreign_undeletable = False
        self.fail_on = {}           # commandType -> nth (1-based) to fail
        self.instruments = [{'mount': 'right', 'instrumentName': 'p20_single_gen2'}]   # 0.3.7: GET /instruments
        self.counts = {}
        self.ids = itertools.count(1)
        self.deleted = []
        self.health = {'api_version': '8.7.0', 'system_version': 'v1.17.0', 'robot_serial': 'OT2TEST', 'name': 'test-ot2',
                       'extra': 'not reported'}
        self.taken_over_after = None  # after this many commands, current_run reads another id
        self.gates = {}               # (commandType, nth) -> (reached Event, release Event)
        self._seen = {}
        # 0.3.12: the gantry (savePosition), motors, and whether the robot was homed since boot
        self.homed = True
        self.gantry = dict(HOME_POS)
        self.motors = {a: True for a in ('x', 'y', 'z_l', 'z_r', 'p_l', 'p_r')}  # B07's real names
        self.motors_status = 200

    def taken(self):
        return self.taken_over_after is not None and self.run_id and len(self.commands) >= self.taken_over_after

    def gate(self, command_type, nth=1):
        """Hold the nth command of a type until released: (reached, release)."""
        g = (threading.Event(), threading.Event())
        self.gates[(command_type, nth)] = g
        return g

    def _maybe_hold(self, path, method, body):
        if method != 'POST' or not path.endswith('/commands') or not body:
            return
        ct = body['data']['commandType']
        with self.lock:
            self._seen[ct] = self._seen.get(ct, 0) + 1
            g = self.gates.get((ct, self._seen[ct]))
        if g:
            g[0].set()
            g[1].wait(10)

    def _now(self, n):
        t = datetime(2026, 12, 4, 12, 0, 0, tzinfo=timezone.utc) + timedelta(milliseconds=10 * n)
        return t.isoformat().replace('+00:00', 'Z')

    def _position(self, ct, params):
        if ct == 'moveToCoordinates':
            return dict(params['coordinates'])
        if ct in ('moveToWell', 'pickUpTip', 'touchTip', 'aspirate', 'dispense', 'blowout'):
            lw = self.labware.get(params.get('labwareId'))
            if lw is None:
                return None
            wl = params.get('wellLocation') or {'origin': 'top', 'offset': {'x': 0, 'y': 0, 'z': 0}}
            setup_lw = {'definition': lw['definition'], 'slot': lw['slot'], 'offset': lw['offset'], 'loadName': lw['loadName']}
            return deck.well_point(setup_lw, params['wellName'], wl.get('origin', 'top'), wl.get('offset'))
        if ct == 'moveToAddressableAreaForDropTip':
            return {'x': 340.0, 'y': 350.0, 'z': 80.0}
        return None

    def handle(self, method, path, query, body, headers):
        self._maybe_hold(path, method, body)
        with self.lock:
            self.requests.append((method, path, query, body))
            assert headers.get('opentrons-version') == '*', 'opentrons-version header missing'
            if path == '/health':
                return _resp(200, dict(self.health))
            if path == '/instruments' and method == 'GET':
                return _resp(200, {'data': list(self.instruments)})
            if path == '/runs' and method == 'GET':
                runs = list(self.protocol_runs)
                if query.get('pageLength'):
                    runs = runs[-int(query['pageLength']):]
                return _resp(200, {'data': runs})
            if path == '/motors/engaged' and method == 'GET':
                if self.motors_status != 200:
                    return _resp(self.motors_status, {'message': 'error'})
                return _resp(200, {k: {'enabled': v} for k, v in self.motors.items()})
            if path == '/maintenance_runs/current_run':
                rid = self.foreign_run or self.run_id
                if self.taken():
                    rid = 'someone-else'
                return _resp(200, {'data': {'id': rid}}) if rid else _resp(404, {'errors': [{'detail': 'no run'}]})
            if path == '/maintenance_runs' and method == 'POST':
                self.run_id = 'mrun-%d' % next(self.ids)
                return _resp(201, {'data': {'id': self.run_id}})
            parts = path.strip('/').split('/')
            if parts[0] == 'maintenance_runs' and len(parts) >= 2:
                rid = parts[1]
                if method == 'DELETE':
                    self.deleted.append(rid)
                    if rid == self.run_id:
                        self.run_id = None
                    if rid == self.foreign_run and not self.foreign_undeletable:
                        self.foreign_run = None
                    return _resp(200, {})
                if rid == self.foreign_run and len(parts) == 3 and parts[2] == 'commands' and method == 'GET':
                    # 0.3.8: the left-open run's commands; a running one finishes after foreign_busy_reads reads
                    cmds = [dict(c) for c in self.foreign_commands]
                    if self.foreign_busy_reads > 0:
                        self.foreign_busy_reads -= 1
                    elif cmds and cmds[-1]['status'] == 'running' and not self.foreign_busy_forever:
                        self.foreign_commands[-1]['status'] = 'succeeded'
                        cmds[-1]['status'] = 'succeeded'
                    return _resp(200, {'data': cmds})
                if rid != self.run_id or self.taken():
                    return _resp(404, RUN_GONE)
                if parts[2] == 'labware_definitions':
                    d = body['data']
                    self.definitions[deck.definition_uri(d)] = d
                    return _resp(201, {'data': {}})
                if parts[2] == 'labware_offsets':
                    d = body['data']
                    self.offsets[(d['definitionUri'], d['location']['slotName'])] = d['vector']
                    return _resp(201, {'data': {}})
                if parts[2] == 'commands' and method == 'POST':
                    return self._command(body['data'], query)
                if parts[2] == 'commands' and method == 'GET':
                    cid = parts[3]
                    for c in self.commands:
                        if c['id'] == cid:
                            return _resp(200, {'data': c})
                    return _resp(404, {})
            return _resp(404, {'errors': [{'detail': 'not found: %s' % path}]})

    def _command(self, data, query):
        ct = data['commandType']
        params = data['params']
        assert data.get('intent') == 'setup'
        n = len(self.commands)
        self.counts[ct] = self.counts.get(ct, 0) + 1
        cmd = {'id': 'cmd-%d' % (n + 1), 'commandType': ct, 'params': params, 'status': 'succeeded',
               'createdAt': self._now(n), 'startedAt': self._now(n), 'completedAt': self._now(n + 1), 'result': {}}
        if self.fail_on.get(ct) == self.counts[ct]:
            cmd['status'] = 'failed'
            cmd['error'] = {'errorType': 'FakeError', 'detail': 'fake failure of %s' % ct}
        elif ct == 'savePosition':
            if not self.homed:
                cmd['status'] = 'failed'
                cmd['error'] = {'errorType': 'MustHomeError', 'detail': 'Current position of pipette is invalid; please home motors.'}
            else:
                cmd['result'] = {'positionId': 'pos-%d' % (n + 1), 'position': dict(self.gantry)}
        elif ct == 'home':
            self.homed = True
            axes = params.get('axes')
            if not axes:
                self.gantry = dict(HOME_POS)
            else:
                self.gantry['z'] = HOME_POS['z']
        elif ct == 'loadPipette':
            cmd['result'] = {'pipetteId': 'pip-real-1' if params.get('mount') != 'left' else 'pip-real-left'}
        elif ct == 'loadLabware':
            lid = 'lw-%s-real' % params['location']['slotName']
            uri = '%s/%s/%s' % (params['namespace'], params['loadName'], params['version'])
            d = self.definitions[uri]
            off = self.offsets.get((uri, params['location']['slotName']), {'x': 0, 'y': 0, 'z': 0})
            self.labware[lid] = {'slot': params['location']['slotName'], 'definition': d, 'offset': off,
                                 'loadName': params['loadName']}
            cmd['result'] = {'labwareId': lid}
        else:
            pos = self._position(ct, params)
            if pos is not None:
                cmd['result'] = {'position': pos}
                self.gantry = dict(pos)
        self.commands.append(cmd)
        if query.get('waitUntilComplete') != 'true':
            queued = dict(cmd)
            queued['status'] = 'queued'
            return _resp(201, {'data': queued})
        return _resp(201, {'data': cmd})


# ── arm Pi ───────────────────────────────────────────────────────────────────

class FakeArm(object):
    def __init__(self, start_pose=None, polls_active=2):
        self.lock = threading.Lock()
        self.calls = []
        self.down = False
        self.recordings = {}
        self.end_pose_of = {}        # recording name -> endPose (the test fills it)
        self.positions = list(start_pose or [2048] * 6)
        self.torque = True
        self.temps = [35] * 6
        self.replay_fire = True
        self.polls_active = polls_active
        self._active_left = 0
        self._pending_pose = None
        self.barcodes = []
        self.arrival_miss = set()     # recording names that end off pose
        self.conveyor_left = 0
        self.plays = []
        self.date = 'Fri, 04 Dec 2026 12:00:00 GMT'
        self.link_clock = None

    def _servos(self):
        return [{'id': i + 1, 'position': int(round(p)), 'speed': 0, 'load': 0, 'voltage': 12.0,
                 'temperature': self.temps[i], 'torque': self.torque} for i, p in enumerate(self.positions)]

    def handle(self, method, path, query, body, headers):
        with self.lock:
            assert headers.get('x-api-key') == 'arm-key', 'x-api-key missing'
            self.calls.append((method, path, body))
            if path == '/sessions/active':
                if self._active_left > 0:
                    self._active_left -= 1
                    if self._active_left == 0 and self._pending_pose is not None:
                        self.positions = list(self._pending_pose)
                        self._pending_pose = None
                    return _resp(200, {'active': {'run_id': 'r', 'kind': 'replay'}}, {'Date': self.date})
                return _resp(200, {'active': None}, {'Date': self.date})
            if path == '/servos/hold' and method == 'POST':
                self.holds = getattr(self, 'holds', 0) + 1
                if getattr(self, 'no_hold_route', False):
                    return _resp(404, {'detail': 'Not Found'})
                self.torque = True
                return _resp(200, {'held': True, 'positions': {str(i + 1): p for i, p in enumerate(self.positions)}})
            if path == '/servos':
                return _resp(200, self._servos())
            if path == '/gpio/status':
                return _resp(200, {'replay_fire': self.replay_fire, 'pins': {}})
            if path == '/recordings/restore':
                self.recordings[body['name']] = body
                return _resp(200, {'restored': body['name'], 'replaced': False, 'path': 'recordings/%s.jsonl' % body['name']})
            if path == '/replay/start':
                assert body['enforce_preflight'] is True and body['preflight_tolerance_steps'] == 50
                name = body['source'].split('/')[-1]
                name = name[:-len('.jsonl')] if name.endswith('.jsonl') else name
                self.plays.append(name)
                end = self.end_pose_of.get(name)
                if end is None and name in self.recordings:
                    # 0.3.5 go-to-start: the restored recording's last frame
                    for line in reversed(self.recordings[name].get('jsonl', '').splitlines()):
                        try:
                            row = json.loads(line)
                        except ValueError:
                            continue
                        if row.get('event') == 'frame':
                            end = row['goal']
                            break
                if end is not None:
                    pose = list(end)
                    if name in self.arrival_miss:
                        pose[0] += 500
                    self._pending_pose = pose
                self._active_left = self.polls_active
                if self.polls_active == 0 and self._pending_pose is not None:
                    self.positions = list(self._pending_pose)
                    self._pending_pose = None
                return _resp(200, {'run_id': 'play-%d' % len(self.plays)})
            if path == '/gpio/pulse':
                return _resp(200, {'pins': [body['pin']], 'ms': body['ms']})
            if path == '/conveyor/pulse':
                self.conveyor_left = 2
                return _resp(200, {'running': True})
            if path == '/conveyor/status':
                if self.conveyor_left > 0:
                    self.conveyor_left -= 1
                    return _resp(200, {'running': True})
                return _resp(200, {'running': False})
            if path == '/barcode/scan':
                code = self.barcodes.pop(0) if self.barcodes else ''
                return _resp(200, {'ok': bool(code), 'code': code} if code else {'ok': False, 'error': 'no barcode read'})
            if path == '/ot2/link':
                return _resp(200, {'clock': self.link_clock} if self.link_clock else {})
            return _resp(404, {'detail': 'not found'})


# ── bridge scan ──────────────────────────────────────────────────────────────

def verify_token(token, secret, device_id, kind, now):
    head, body, sig = token.split('.')
    expected = hmac.new(secret.encode(), (head + '.' + body).encode(), hashlib.sha256).digest()
    given = base64.urlsafe_b64decode(sig + '=' * (-len(sig) % 4))
    if not hmac.compare_digest(expected, given):
        return 401
    claims = json.loads(base64.urlsafe_b64decode(body + '=' * (-len(body) % 4)))
    if claims.get('aud') != 'ot2-bridge' or now > claims['exp'] + 30:
        return 401
    if claims.get('deviceId') != device_id or (kind and kind not in claims.get('kinds', [])):
        return 403
    return 200


class FakeBridge(object):
    def __init__(self, secret='bridge-secret', device_id='ot2-b14-bridge', now=None):
        self.secret = secret
        self.device_id = device_id
        self.barcodes = []
        self.calls = []
        self.down = False
        self.now = now

    def handle(self, method, path, query, body, headers):
        import time
        auth = headers.get('authorization', '')
        token = auth[7:] if auth.lower().startswith('bearer ') else ''
        kind = 'scan' if path.endswith('/scan') else None
        status = verify_token(token, self.secret, self.device_id, kind, self.now or time.time()) if token else 401
        self.calls.append((method, path, body, status))
        if status != 200:
            return _resp(status, {'error': 'token'})
        if path == '/bridge/health':
            return _resp(200, {'ok': True})
        if path == '/bridge/scan':
            code = self.barcodes.pop(0) if self.barcodes else None
            return _resp(200, {'barcode': code, 'rawPayload': code, 'error': None if code else 'no read'})
        return _resp(404, {})


# ── BIMS ─────────────────────────────────────────────────────────────────────

class FakeBims(object):
    def __init__(self):
        self.lock = threading.Lock()
        self.events = {}            # runId -> {seq: event}
        self.batches = []
        self.heartbeats = []
        self.decisions = {}         # cart -> decision
        self.check_calls = []
        self.controls = []          # [{seq, action}]
        self.control_gate = None    # callable(event list) -> bool: release controls only once it holds
        self.assignments = []
        self.down = False
        self.check_down = False
        self.check_status = None    # an HTTP status check-cart answers instead (409: BIMS has the run as ended)
        self.reject = {}            # runId -> HTTP status /events answers for it
        self.control_calls = 0

    def all_events(self, run_id):
        with self.lock:
            return [self.events[run_id][k] for k in sorted(self.events.get(run_id, {}))]

    def handle(self, method, path, query, body, headers):
        assert headers.get('x-agent-api-key') == 'agent-key'
        prefix = '/api/agent/step-runner'
        assert path.startswith(prefix)
        route = path[len(prefix):]
        with self.lock:
            if route == '/events':
                if body['runId'] in self.reject:
                    return _resp(self.reject[body['runId']], {'error': 'Run Not Found'})
                self.batches.append(len(body['events']))
                assert len(body['events']) <= 200
                store = self.events.setdefault(body['runId'], {})
                for e in body['events']:
                    store.setdefault(e['seq'], e)
                return _resp(200, {'accepted': len(body['events']), 'control': None})
            if route == '/heartbeat':
                self.heartbeats.append(body)
                return _resp(200, {'ok': True, 'serverTime': '2026-12-04T12:00:00Z'})
            if route == '/check-cart':
                self.check_calls.append(body)
                if self.check_down:
                    raise LinkError('check-cart timed out')
                if self.check_status:
                    return _resp(self.check_status, {'error': 'Run Not Active'})
                return _resp(200, {'decision': self.decisions.get(body['cart'], 'fill'), 'reason': None})
            if route == '/control':
                self.control_calls += 1
                after = int(query.get('after', 0))
                for c in self.controls:
                    if c['seq'] > after and (c.get('when') is None or c['when']()):
                        return _resp(200, {'seq': c['seq'], 'action': c['action']})
                return _resp(204, None)
            if route == '/assignment':
                if self.assignments:
                    return _resp(200, self.assignments.pop(0))
                return _resp(204, None)
        return _resp(404, {})


class OfflineGate(object):
    """Wrap a fake so it can be switched off (LinkError) mid-test."""

    def __init__(self, fake):
        self.fake = fake
        self.down = False

    def handle(self, *a):
        return self.fake.handle(*a)


# ── calibrator serial ────────────────────────────────────────────────────────

class FakeSerial(object):
    """The calibrator: 'C' → 'x:y' line; after 'X'/'Y' it answers that byte
    on the k-th read (k = steps; None = never)."""

    def __init__(self, baseline=(0.0, 0.0), probes=None, baseline_ok=True):
        self.baseline = baseline
        self.baseline_ok = baseline_ok   # False: the discovery 'C' answers, the run's baseline 'C' does not
        self._c_count = 0
        self.probes = list(probes or [])   # [(xSteps, ySteps)]
        self.timeout = 0.5
        self.is_open = True
        self._line = b''
        self._armed = None
        self._left = None
        self._probe_i = -1
        self.writes = []

    def reset_input_buffer(self):
        self._line = b''

    def write(self, data):
        self.writes.append(data)
        if data == b'C':
            self._c_count += 1
            ok = self.baseline_ok or self._c_count == 1
            self._line = ('%s:%s\n' % self.baseline).encode() if ok else b'garbage\n'
        elif data == b'X':
            self._probe_i += 1
            xs = self.probes[self._probe_i][0] if self._probe_i < len(self.probes) else None
            self._armed, self._left = b'X', xs
        elif data == b'Y':
            ys = self.probes[self._probe_i][1] if 0 <= self._probe_i < len(self.probes) else None
            self._armed, self._left = b'Y', ys

    def flush(self):
        pass

    def readline(self):
        line, self._line = self._line, b''
        return line

    def read(self, n=1):
        if self._armed is None or self._left is None:
            return b''
        self._left -= 1
        if self._left <= 0:
            b, self._armed = self._armed, None
            return b
        return b''

    def close(self):
        self.is_open = False
