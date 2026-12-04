"""The cross-language contract (spec §12): every
src/lib/step-program/__vectors__/*.json is {program, scenario, expected: SimResult}.
The runner, driven by fakes that answer as the scenario says, must send the
same OT-2 command sequence and the same arm call sequence as `expected`.

Comparison rules (the golden test's, spec §6.7):
  - commands from setup (no stepId) are left out on both sides;
  - the Safe Stop's commands (program.safeStop step ids) are compared with the
    OT-2 track's, so a failing vector proves the Safe Stop sequence too;
  - the placeholder ids 'pipette' / 'tiprack' / 'tuberack' stand for the ids
    loadPipette / loadLabware returned;
  - coordinates and well offsets within 0.01 mm, every other number within 1e-6;
  - arm calls are compared per track (the OT-2 track's arm-chute scans apart
    from the arm track's calls), consecutive repeats of the polls
    GET /sessions/active and GET /conveyor/status count as one, and a replay
    source is compared by its recording name.
Skips when the vectors are not there (they are written by the checker/simulator builder).
"""
import glob
import json
import time
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

import program as prog  # noqa: E402
from harness import Harness  # noqa: E402

REPO = os.path.abspath(os.path.join(ROOT, '..', '..'))
# STEP_VECTORS_DIR overrides the folder (to replay vectors from elsewhere by hand).
VECTORS = os.environ.get('STEP_VECTORS_DIR') or os.path.join(REPO, 'src', 'lib', 'step-program', '__vectors__')
POLLS = ('/sessions/active', '/conveyor/status')
COARSE_KEYS = ('coordinates', 'offset', 'wellLocation')


def vector_files():
    return sorted(glob.glob(os.path.join(VECTORS, '*.json')))


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def diff(a, b, path=()):
    """None when equal under the tolerances, else a short description."""
    if _num(a) and _num(b):
        tol = 0.01 if any(k in COARSE_KEYS for k in path) else 1e-6
        return None if abs(float(a) - float(b)) <= tol else '%s: %r != %r' % ('.'.join(path), a, b)
    if isinstance(a, dict) and isinstance(b, dict):
        keys = set(a) | set(b)
        for k in sorted(keys):
            if k not in a or k not in b:
                return '%s: key %s only on one side' % ('.'.join(path), k)
            d = diff(a[k], b[k], path + (k,))
            if d:
                return d
        return None
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return '%s: length %d != %d' % ('.'.join(path), len(a), len(b))
        for i, (x, y) in enumerate(zip(a, b)):
            d = diff(x, y, path + (str(i),))
            if d:
                return d
        return None
    return None if a == b else '%s: %r != %r' % ('.'.join(path), a, b)


def placeholders(obj, ids):
    if isinstance(obj, dict):
        return {k: (ids.get(v, v) if k in ('pipetteId', 'labwareId') else placeholders(v, ids)) for k, v in obj.items()}
    if isinstance(obj, list):
        return [placeholders(v, ids) for v in obj]
    return obj


def source_name(body):
    if isinstance(body, dict) and isinstance(body.get('source'), str):
        b = dict(body)
        # The Pi's path and the simulator's 'recording:<name>' both name the
        # same upload: compare the recording name only.
        src = b['source']
        if src.startswith('recording:'):
            src = src[len('recording:'):]
        src = src.replace('\\', '/').rsplit('/', 1)[-1]
        if src.endswith('.jsonl'):
            src = src[:-len('.jsonl')]
        b['source'] = src
        return b
    return body


def collapse(calls):
    out = []
    for c in calls:
        if out and c[0] == 'GET' and c[1] in POLLS and out[-1][:2] == c[:2] and out[-1][3] == c[3]:
            continue
        out.append(c)
    return out


def arm_by_track(calls, track_of):
    """calls: [(method, path, body, stepId)] -> {track: [(method, path, body, stepId)]}."""
    out = {'ot2': [], 'arm': []}
    for m, p, b, s in calls:
        t = track_of.get(s)
        if t in out:
            out[t].append((m, p, source_name(b), s))
    return {t: collapse(v) for t, v in out.items()}


def run_vector(self, path):
    with open(path, encoding='utf-8') as f:
        v = json.load(f)
    program, scenario, expected = v['program'], v['scenario'], v['expected']
    carts = int(program['meta']['carts'])
    barcodes = scenario.get('barcodes') or {}
    decisions = {int(k): d for k, d in (scenario.get('decisions') or {}).items()}
    probes = [(p.get('xSteps'), p.get('ySteps')) for p in scenario.get('probes') or []]
    base = scenario.get('baseline') or {'x': 0, 'y': 0}
    h = Harness(program, decisions=decisions,
                barcodes=[barcodes.get(str(i), barcodes.get(i, '')) for i in range(1, carts + 1)],
                baseline=(base['x'], base['y']), probes=probes or [(None, None)],
                tracker=scenario.get('trackerTipIndex'))
    try:
        # An operator hold (No Tip Detected, Tiprack Empty) is answered with Resume,
        # as the vector scenarios assume.
        h.start()
        seq, deadline = 0, time.time() + 120
        while h.thread.is_alive() and time.time() < deadline:
            if h.executor.state == 'paused':
                seq += 1
                h.executor.handle_control({'seq': seq, 'action': 'resume'})
            time.sleep(0.02)
        state = h.wait(timeout=1)
        track_of = {}
        for t in ('ot2', 'arm'):
            for s in prog.walk(program['tracks'][t]):
                track_of[s['id']] = t
        # The Safe Stop runs on the OT-2 (the runner sends it on its own 'runner' track).
        safe_ids = set()
        for s in prog.walk(program.get('safeStop') or []):
            track_of[s['id']] = 'ot2'
            safe_ids.add(s['id'])
        ids = {h.executor.ids.get('pipette'): 'pipette', h.executor.ids.get('tiprack'): 'tiprack',
               h.executor.ids.get('tuberack'): 'tuberack'}
        got = [{'commandType': ct, 'params': placeholders(params, ids), 'stepId': sid}
               for ct, params, sid in h.commands() if sid in track_of]
        want = [{'commandType': c['commandType'], 'params': c['params'], 'stepId': c['stepId']}
                for c in expected['ot2'] if c.get('stepId') in track_of]
        for i, (g, w) in enumerate(zip(got, want)):
            d = diff(g, w)
            self.assertIsNone(d, '%s: OT-2 command %d (%s / %s): %s' % (os.path.basename(path), i, w['stepId'],
                                                                         w['commandType'], d))
        self.assertEqual(len(got), len(want), '%s: OT-2 command count' % os.path.basename(path))

        got_arm = arm_by_track(h.arm.log, track_of)
        want_arm = arm_by_track([(c['method'], c['path'], c.get('body'), c.get('stepId')) for c in expected['arm']],
                                track_of)
        for t in ('arm', 'ot2'):
            g, w = got_arm[t], want_arm[t]
            for i, (a, b) in enumerate(zip(g, w)):
                d = diff(list(a), list(b))
                self.assertIsNone(d, '%s: %s-track arm call %d (%s %s): %s' % (os.path.basename(path), t, i, b[0],
                                                                               b[1], d))
            self.assertEqual(len(g), len(w), '%s: %s-track arm call count' % (os.path.basename(path), t))

        want_safe = [c['stepId'] for c in want if c['stepId'] in safe_ids]
        if expected.get('error'):
            self.assertEqual(state, 'failed')
            # A failing run ends with the Safe Stop; the comparison above checked every one of its commands.
            self.assertTrue(want_safe, '%s: expected a Safe Stop' % os.path.basename(path))
            self.assertEqual(want_safe, [c['stepId'] for c in got if c['stepId'] in safe_ids])
        else:
            self.assertEqual(want_safe, [], '%s: Safe Stop in a run that should complete' % os.path.basename(path))
            self.assertEqual(state, 'completed', h.states())
    finally:
        h.cleanup()

@unittest.skipUnless(vector_files(), 'no vectors in src/lib/step-program/__vectors__ on this branch')
class TestVectors(unittest.TestCase):
    def test_every_vector(self):
        for path in vector_files():
            with self.subTest(vector=os.path.basename(path)):
                run_vector(self, path)


class TestComparisonRules(unittest.TestCase):
    """The comparison helpers and the vector plumbing (always run)."""

    def test_plumbing_on_a_self_made_vector(self):
        import shutil
        import tempfile
        import programs
        program = programs.build(carts=2, chain=True)
        scenario = {'decisions': {'1': 'fill', '2': 'skip'}, 'barcodes': {'1': 'C1', '2': 'C2'},
                    'baseline': {'x': 0.2, 'y': -0.1}, 'probes': [{'xSteps': 20, 'ySteps': 9}], 'trackerTipIndex': 4}
        h = Harness(program, decisions={1: 'fill', 2: 'skip'}, barcodes=['C1', 'C2'], baseline=(0.2, -0.1),
                    probes=[(20, 9)], tracker=4)
        try:
            self.assertEqual(h.run(), 'completed')
            ids = {h.executor.ids['pipette']: 'pipette', h.executor.ids['tiprack']: 'tiprack',
                   h.executor.ids['tuberack']: 'tuberack'}
            ot2 = [{'commandType': ct, 'params': placeholders(pr, ids), 'stepId': sid} for ct, pr, sid in h.commands()]
            arm = [{'method': m, 'path': pth, 'body': b, 'stepId': sid} for m, pth, b, sid in h.arm.log if sid]
        finally:
            h.cleanup()
        tmp = tempfile.mkdtemp()
        try:
            path = os.path.join(tmp, 'self.json')
            with open(path, 'w') as f:
                json.dump({'program': program, 'scenario': scenario,
                           'expected': {'ot2': ot2, 'arm': arm, 'timeline': [], 'finalVars': {}, 'error': None}}, f)
            run_vector(self, path)
            # A changed coordinate beyond 0.01 mm is caught
            for c in ot2:
                if c['commandType'] == 'moveToCoordinates':
                    c['params']['coordinates']['x'] += 0.05
                    break
            with open(path, 'w') as f:
                json.dump({'program': program, 'scenario': scenario,
                           'expected': {'ot2': ot2, 'arm': arm, 'timeline': [], 'finalVars': {}, 'error': None}}, f)
            with self.assertRaises(AssertionError):
                run_vector(self, path)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_tolerances(self):
        self.assertIsNone(diff({'coordinates': {'x': 1.0}}, {'coordinates': {'x': 1.009}}))
        self.assertIsNotNone(diff({'coordinates': {'x': 1.0}}, {'coordinates': {'x': 1.02}}))
        self.assertIsNone(diff({'volume': 1.6}, {'volume': 1.6 + 1e-9}))
        self.assertIsNotNone(diff({'volume': 1.6}, {'volume': 1.601}))
        self.assertIsNotNone(diff({'a': 1}, {'b': 1}))

    def test_placeholders_and_collapse(self):
        self.assertEqual(placeholders({'pipetteId': 'p-1', 'x': {'labwareId': 'l-1'}}, {'p-1': 'pipette', 'l-1': 'tuberack'}),
                         {'pipetteId': 'pipette', 'x': {'labwareId': 'tuberack'}})
        calls = [('GET', '/sessions/active', None, 's'), ('GET', '/sessions/active', None, 's'), ('GET', '/servos', None, 's')]
        self.assertEqual(len(collapse(calls)), 2)
        self.assertEqual(source_name({'source': 'recordings/sp-1-a.jsonl'})['source'], 'sp-1-a')


if __name__ == '__main__':
    unittest.main()
