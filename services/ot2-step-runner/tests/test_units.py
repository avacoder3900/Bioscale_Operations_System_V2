"""Unit tests: program parsing, tube model, bridge token, tip tracker, probe,
calibrator discovery, journal, watchdog, config."""
import bisect
import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from collections import OrderedDict

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

import deck  # noqa: E402
import fakes  # noqa: E402
import journal as journal_mod  # noqa: E402
import program as prog  # noqa: E402
import programs  # noqa: E402
import scanner  # noqa: E402
import tube_model  # noqa: E402
from calibrator import Calibrator, parse_baseline  # noqa: E402
from http_util import LinkError  # noqa: E402
import probe as probe_mod  # noqa: E402
from probe import ProbeRejected, calibrate_tip, probe_once  # noqa: E402
from tips import TipTracker  # noqa: E402
from watchdog import ArmWatchdog  # noqa: E402


class TestProgram(unittest.TestCase):
    def test_built_programs_parse(self):
        for kw in ({}, {'carts': 3, 'chain': True}, {'carts': 2}, {'lift_mode': 'safeHeight'},
                   {'extras': True, 'scan_source': 'arm-chute'}):
            p = programs.build(**kw)
            self.assertEqual(prog.parse(json.dumps(p))['schema'], prog.SCHEMA)

    def test_stamp(self):
        text = json.dumps(programs.build())
        stamp = hashlib.sha256(text.encode('utf-8')).hexdigest()
        self.assertTrue(prog.verify_stamp(text, stamp))
        self.assertTrue(prog.verify_stamp(text, stamp.upper()))
        self.assertFalse(prog.verify_stamp(text + ' ', stamp))
        self.assertFalse(prog.verify_stamp(text, None))

    def test_refusals(self):
        def refused(mut):
            p = programs.build()
            mut(p)
            with self.assertRaises(prog.ProgramError):
                prog.validate(p)
        refused(lambda p: p.__setitem__('schema', 'bims.step-program/2'))
        refused(lambda p: p['tracks']['arm'].append({'id': 'x', 'label': 'X', 'type': 'home'}))
        refused(lambda p: p['tracks']['ot2'].append({'id': 'y', 'label': 'Y', 'type': 'playArm'}))
        refused(lambda p: p['tracks']['ot2'].append(dict(p['tracks']['ot2'][0])))  # duplicate id
        refused(lambda p: p['tracks']['ot2'].append({'id': 'z', 'label': 'Z', 'type': 'teleport'}))
        refused(lambda p: p['runner'].__setitem__('lookahead', 9))
        refused(lambda p: p['runner'].__setitem__('armLinkLostMs', 100))
        refused(lambda p: p['safeStop'].append({'id': 'q', 'label': 'Q', 'type': 'aspirate', 'volume': 1, 'flowRate': 1,
                                                'well': 'A3', 'depth': 'tubeModel', 'draw': True}))
        refused(lambda p: p['setup']['tubeModel'].__setitem__('table', [[100, 1], [50, 2]]))
        # 0.6.8: real fills only. A dry program, or any liquid step with draw false, is refused.
        refused(lambda p: p['meta'].__setitem__('fluid', 'dry'))
        refused(lambda p: next(s for s in prog.walk(p['tracks']['ot2']) if s['type'] == 'aspirate').__setitem__('draw', False))
        refused(lambda p: p['safeStop'][2].__setitem__('draw', False))
        with self.assertRaises(prog.ProgramError):
            prog.parse('{not json')

    def test_reagent_fields(self):
        """0.7.0: the reagent contract fields are optional, checked when present."""
        def reagent(p):
            tm = p['setup']['tubeModel']
            models = []
            for w in ('D3', 'D4'):
                m = dict(tm, well=w, lookup='clamped', rimZ=89.0, bottomZ=48.2)
                models.append(m)
            p['meta']['fluid'] = 'reagent'
            p['setup']['tubeModel'] = models[0]
            p['setup']['tubeModels'] = models
            p['setup']['sourceVolumes'] = {'D3': 107.0, 'D4': 107.0}
            p['setup']['tipTracker'] = 'reagent'
            return p

        p = reagent(programs.build())
        prog.validate(p)
        self.assertEqual(sorted(prog.tube_models(p)), ['D3', 'D4'])
        self.assertEqual(prog.source_volumes(p), {'D3': 107.0, 'D4': 107.0})
        w = programs.build()
        self.assertEqual(prog.source_volumes(w), {'A3': float(w['setup']['sourceVolume'])})
        # A blow-out at the bottom, a geometry, a dispense source and 'held' in the Safe Stop are accepted.
        bo = next(s for s in prog.walk(p['tracks']['ot2']) if s['type'] == 'blowOut')
        bo.update(origin='bottom', offset={'x': 0, 'y': 0, 'z': 2.4})
        pr = next(s for s in prog.walk(p['tracks']['ot2']) if s['type'] == 'probeTip')
        pr['geometry'] = {'xStart': {'dx': -1.4, 'dy': -7.0}, 'yStart': {'dx': 8.829, 'dy': -7.5}, 'exit': {'dx': 2, 'dy': 1}}
        next(s for s in prog.walk(p['tracks']['ot2']) if s['type'] == 'dispense')['source'] = 'D3'
        for s in p['safeStop']:
            if s['type'] in ('moveToWell', 'blowOut'):
                s['well'] = 'held'
        prog.validate(p)

        def refused(mut):
            q = reagent(programs.build())
            mut(q)
            with self.assertRaises(prog.ProgramError):
                prog.validate(q)
        refused(lambda q: q['meta'].__setitem__('fluid', 'oil'))
        refused(lambda q: q['setup']['tubeModels'][1].__setitem__('lookup', 'linear'))
        refused(lambda q: q['setup'].__setitem__('sourceVolumes', {'D3': 107.0}))
        refused(lambda q: q['setup'].__setitem__('tubeModels', [q['setup']['tubeModels'][1]]))
        refused(lambda q: q['setup'].__setitem__('tipTracker', 'wax'))
        refused(lambda q: next(s for s in prog.walk(q['tracks']['ot2']) if s['type'] == 'blowOut').__setitem__('origin', 'side'))
        refused(lambda q: next(s for s in prog.walk(q['tracks']['ot2']) if s['type'] == 'blowOut').__setitem__('well', 'held'))
        refused(lambda q: next(s for s in prog.walk(q['tracks']['ot2']) if s['type'] == 'probeTip').__setitem__(
            'geometry', {'xStart': {'dx': -1.4}, 'yStart': {'dx': 8.829, 'dy': -7.5}, 'exit': {'dx': 2, 'dy': 1}}))
        w = programs.build()
        w['setup']['sourceVolumes'] = {'A3': 100.0}
        with self.assertRaises(prog.ProgramError):
            prog.validate(w)

    def test_questions(self):
        p = programs.build(carts=2)
        self.assertEqual(prog.first_play(p)['id'], 'arm.grab1')
        self.assertTrue(prog.any_fires(p))
        self.assertEqual(prog.scan_sources(p), {'ot2-scanner'})
        self.assertTrue(prog.probe_enabled(p))


def py_source_height(source_volume, bottom):
    """Verbatim from Wax_Filling_GEN7_ArmStage.py (dict + bisect over list(keys))."""
    lookup_table_2mL = {50: 3.80, 100: 4.15, 150: 5.65, 200: 6.57, 300: 7.71, 400: 9.90, 500: 11.10, 750: 15.01,
                        1000: 19.12, 1500: 26.33, 2000: 33.60, 2250: 37.06}
    keys = list(lookup_table_2mL)
    c = bisect.bisect_left(list(lookup_table_2mL.keys()), source_volume)
    ratio = (source_volume - keys[c]) / (keys[c + 1] - keys[c])
    corr = (lookup_table_2mL[keys[c + 1]] - lookup_table_2mL[keys[c]]) * ratio
    return bottom + lookup_table_2mL[keys[c]] + corr


class TestDeckZones(unittest.TestCase):
    ZONES = [
        {'name': 'stage', 'min': {'x': 180, 'y': 190, 'z': 0}, 'max': {'x': 230, 'y': 240, 'z': 92}},
        {'name': 'calibrator', 'min': {'x': 50, 'y': 190, 'z': 0}, 'max': {'x': 70, 'y': 207, 'z': 88}},
        {'name': 'scan', 'min': {'x': 218, 'y': 246, 'z': 127.75}, 'max': {'x': 222, 'y': 250, 'z': 129.75}},
        {'name': 'tube', 'min': {'x': 0, 'y': 271.5, 'z': 0}, 'max': {'x': 125, 'y': 357, 'z': 116}},
    ]

    def test_guarded_zones_below_lifted_z(self):
        z = self.ZONES
        # Only the scan is guarded since §14.23 (2026-12-09): the stage and calibrator are open to arm plays
        self.assertFalse(deck.in_arm_zone(z, 150, {'x': 200, 'y': 220, 'z': 85}))     # stage
        self.assertFalse(deck.in_arm_zone(z, 150, {'x': 59, 'y': 204, 'z': 26}))      # calibrator
        # The scan position is protected like the stage (spec §14.10)
        self.assertTrue(deck.in_arm_zone(z, 150, {'x': 220.181, 'y': 248.047, 'z': 129.75}))
        self.assertFalse(deck.in_arm_zone(z, 150, {'x': 63, 'y': 344, 'z': 80}))      # tube
        self.assertFalse(deck.in_arm_zone(z, 150, {'x': 200, 'y': 220, 'z': 160}))    # lifted

    def test_low_over_a_guarded_zone_counts_whatever_the_box_z(self):
        # geometry.ts guardedZoneAt: x/y in the zone and z < liftedZ, the box's z range ignored.
        z = self.ZONES
        self.assertFalse(deck.in_arm_zone(z, 150, {'x': 199.181, 'y': 226.647, 'z': 140.0}))  # Safe Height over the stage: open
        self.assertTrue(deck.in_arm_zone(z, 150, {'x': 220.181, 'y': 248.047, 'z': 95.0}))   # low over the scan box
        self.assertTrue(deck.in_arm_zone(z, 150, {'x': 220.181, 'y': 248.047, 'z': 129.7501}))  # a hair over the scan box
        self.assertFalse(deck.in_arm_zone(z, 150, {'x': 199.181, 'y': 226.647, 'z': 150.0}))  # at liftedZ
        self.assertEqual(deck.zone_at_xy(z, {'x': 63, 'y': 344}), 'tube')
        self.assertEqual(deck.zone_at_xy(z, {'x': 5, 'y': 5}), 'open')

    def test_slot_origins(self):
        self.assertEqual(deck.SLOT_ORIGINS['10'], (0.0, 271.5, 0.0))


class TestTubeModel(unittest.TestCase):
    def setUp(self):
        self.m = programs.build()['setup']['tubeModel']

    def test_source_height_matches_py(self):
        for v in (0, 10, 38.5, 50, 75, 99.9, 100, 120, 333.3, 999, 1000, 1499.5, 1999.99):
            self.assertAlmostEqual(tube_model.source_height(self.m, v), py_source_height(v, self.m['bottomZ']), places=12)

    def test_bisect_left_quirk_kept(self):
        # 75 uL: the .py reads rows 100 and 150 (bisect_left gives the first key >= 75), extrapolating backwards.
        b = self.m['bottomZ']
        self.assertAlmostEqual(tube_model.source_height(self.m, 75) - b, 4.15 + (5.65 - 4.15) * (75 - 100) / 50.0)

    def test_out_of_range_raises_like_py(self):
        with self.assertRaises(tube_model.TubeModelError):
            tube_model.source_height(self.m, 2000.5)
        with self.assertRaises(IndexError):
            py_source_height(2000.5, 0)

    def test_tube_depth_for(self):
        rim, bottom = self.m['rimZ'], self.m['bottomZ']
        d = tube_model.tube_depth_for(self.m, 500, 17.9)
        self.assertAlmostEqual(d, rim - py_source_height(500 - 17.9, bottom) + 2)
        # Clamped to the floor + min clearance
        self.assertAlmostEqual(tube_model.tube_depth_for(self.m, 0, 17.9), rim - (bottom + 1.5))
        self.assertTrue(tube_model.clamped(self.m, 0, 17.9))
        # Too deep -> None; aspirate refuses, park falls back to the floor
        deep = dict(self.m, maxDepthBelowRim=10)
        self.assertIsNone(tube_model.tube_depth_for(deep, 100, 17.9))
        with self.assertRaises(tube_model.TubeModelError):
            tube_model.aspirate_depth(deep, 100, 17.9)
        self.assertAlmostEqual(tube_model.park_depth(deep, 100, 17.9, 11.5), rim - (bottom + 1.5))
        # park uses max(holding, remainder)
        self.assertAlmostEqual(tube_model.park_depth(self.m, 500, 0, 11.5), tube_model.tube_depth_for(self.m, 500, 11.5))
        self.assertAlmostEqual(tube_model.park_depth(self.m, 500, 17.9, 11.5), tube_model.tube_depth_for(self.m, 500, 17.9))


# Shared test vector: the SAME literal as scripts/test_ot2_bridge_server.py and bridge-token.test.ts
VECTOR_SECRET = "ot2-bridge-shared-test-vector-secret"
VECTOR_CLAIMS = OrderedDict([
    ("aud", "ot2-bridge"), ("robotId", "robot-test-0001"), ("deviceId", "ot2-b99-bridge"),
    ("kinds", ["sweep", "scan"]), ("sub", "vector-user"), ("iat", 1790000000),
    ("exp", 1790000300), ("jti", "vector-jti-0001"),
])
VECTOR_TOKEN = (
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."
    "eyJhdWQiOiJvdDItYnJpZGdlIiwicm9ib3RJZCI6InJvYm90LXRlc3QtMDAwMSIsImRldmljZUlkIjoib3QyLWI5OS1icmlkZ2UiLCJr"
    "aW5kcyI6WyJzd2VlcCIsInNjYW4iXSwic3ViIjoidmVjdG9yLXVzZXIiLCJpYXQiOjE3OTAwMDAwMDAsImV4cCI6MTc5MDAwMDMwMCwi"
    "anRpIjoidmVjdG9yLWp0aS0wMDAxIn0."
    "OCrG02Thi-nfRaIAHmoUsuE_RzXE3cvB3ZvTLTV0Mo4"
)


def py_reagent_depth(source_volume, aspirate_volume, min_tip_clearance):
    """Verbatim from Reagent_Filling_GEN7_ArmStage.py (liquid_height + aspirate_depth_below_rim)."""
    TUBE_RIM_HEIGHT, TUBE_BOTTOM_HEIGHT, ASPIRATE_COVER = 89.0, 48.20, 2.0
    LOOKUP_TABLE = ((50, 0.01), (100, 0.02), (150, 0.03), (200, 1.27), (300, 2.41), (400, 4.60),
                    (500, 5.80), (750, 9.71), (1000, 13.82), (1500, 22.03), (2000, 28.30), (2250, 31.76))

    def liquid_height(volume):
        vols = [v for v, _ in LOOKUP_TABLE]
        hs = [h for _, h in LOOKUP_TABLE]
        if volume <= vols[0]:
            return hs[0]
        if volume >= vols[-1]:
            return hs[-1]
        i = bisect.bisect_left(vols, volume)
        f = (volume - vols[i - 1]) / (vols[i] - vols[i - 1])
        return hs[i - 1] + (hs[i] - hs[i - 1]) * f
    target = TUBE_BOTTOM_HEIGHT + liquid_height(source_volume - aspirate_volume) - ASPIRATE_COVER
    floor = TUBE_BOTTOM_HEIGHT + float(min_tip_clearance)
    return TUBE_RIM_HEIGHT - max(target, floor)


REAGENT_MODEL = {'well': 'D3', 'rimZ': 89.0, 'bottomZ': 48.2, 'coverMm': 2.0, 'maxDepthBelowRim': 40.8,
                 'minTipClearance': 1.5, 'deadVolume': 50.0, 'lookup': 'clamped',
                 'table': [[50, 0.01], [100, 0.02], [150, 0.03], [200, 1.27], [300, 2.41], [400, 4.60], [500, 5.80],
                           [750, 9.71], [1000, 13.82], [1500, 22.03], [2000, 28.30], [2250, 31.76]]}


class TestReagentTubeModel(unittest.TestCase):
    """0.7.0: the reagent .py's clamped lookup, the same doubles."""

    def test_same_depth_as_the_py(self):
        for src in (50.0, 107.0, 164.0, 221.0, 278.0, 620.0, 1418.0, 2300.0, 3000.0):
            for asp in (68.979, 30.0, 0.0):
                for clr in (1.5, 0.3, 5.0):
                    m = dict(REAGENT_MODEL, minTipClearance=clr)
                    self.assertEqual(tube_model.aspirate_depth(m, src, asp), py_reagent_depth(src, asp, clr))

    def test_never_refused_and_floored(self):
        # Below the table's first key: clamped, the floor wins (rim - bottom - clearance).
        self.assertAlmostEqual(tube_model.aspirate_depth(REAGENT_MODEL, 10.0, 68.979), 89.0 - 48.2 - 1.5, places=9)
        # Past the table's last key: clamped to its height.
        self.assertAlmostEqual(tube_model.aspirate_depth(REAGENT_MODEL, 9000.0, 0.0), 89.0 - (48.2 + 31.76 - 2.0), places=9)
        self.assertEqual(tube_model.park_depth(REAGENT_MODEL, 278.0, 0.0, 1.979), py_reagent_depth(278.0, 1.979, 1.5))

    def test_wax_model_unchanged(self):
        wax = {k: v for k, v in REAGENT_MODEL.items() if k != 'lookup'}
        self.assertFalse(tube_model.is_clamped(wax))
        self.assertTrue(tube_model.is_clamped(REAGENT_MODEL))


class TestProbeGeometryAndState(unittest.TestCase):
    """0.7.0: the reagent probe's start points; each pipette's own last adjust."""
    GEO = {'xStart': {'dx': -1.4, 'dy': -7.0}, 'yStart': {'dx': 8.829, 'dy': -7.5}, 'exit': {'dx': 2, 'dy': 1}}

    def test_reagent_start_points(self):
        ops, ser = with_ser([(12, 15)])
        adj, ok, why = probe_once(ops, ser, 125.181, 173.247, 40.8, (0.4, -0.2), 4.0, self.GEO)
        self.assertTrue(ok, why)
        self.assertEqual(adj, {'x': round(0.4 - py_shift_after(12), 1), 'y': round(-0.2 - py_shift_after(15), 1)})
        moves = [m for m in ops.log if m[0] == 'move']
        self.assertEqual(moves[1][1:], (125.181 - 1.4, 173.247 - 7.0, 40.8, True, 20))
        self.assertEqual(moves[7][1:], (125.181 + 8.829, 173.247 - 7.5, 40.8, True, 20))
        self.assertEqual(moves[-1][1:], (127.181, 174.247, 40.8, True, 20))

    def test_step_geometry_reaches_the_probe(self):
        ops, ser = with_ser([(12, 15)])
        calibrate_tip(ops, ser, dict(STEP, geometry=self.GEO), (0.4, -0.2))
        moves = [m for m in ops.log if m[0] == 'move']
        self.assertEqual(moves[1][1:3], (125.181 - 1.4, 173.247 - 7.0))
        self.assertEqual(probe_mod.geometry_of(STEP), probe_mod.WAX_GEOMETRY)

    def test_stand_in_follows_the_geometry(self):
        sw = probe_mod.StandInSwitch(125.0, 173.0, 12, 15, self.GEO)
        self.assertAlmostEqual(sw.trip_x, 125.0 - 1.4 - probe_mod.shift_at(12))
        self.assertAlmostEqual(sw.trip_y, 173.0 - 7.5 - probe_mod.shift_at(15))

    def test_adjust_per_pipette(self):
        import robot_state
        old = {'pipette': {'name': 'p20_single_gen2', 'mount': 'right'}, 'probeAdjust': {'x': -1.3, 'y': -1.6}}
        self.assertEqual(robot_state.last_probe_adjust(old, 'p20_single_gen2'), {'x': -1.3, 'y': -1.6})
        self.assertIsNone(robot_state.last_probe_adjust(old, 'p300_single_gen2'))
        both = robot_state.probe_adjusts_after(old, 'p300_single_gen2', {'x': 0.2, 'y': 0.1})
        self.assertEqual(both, {'p20_single_gen2': {'x': -1.3, 'y': -1.6}, 'p300_single_gen2': {'x': 0.2, 'y': 0.1}})
        new = {'pipette': {'name': 'p300_single_gen2'}, 'probeAdjust': {'x': 0.2, 'y': 0.1}, 'probeAdjusts': both}
        self.assertEqual(robot_state.last_probe_adjust(new, 'p20_single_gen2'), {'x': -1.3, 'y': -1.6})
        # A stood-in run keeps the map as it was.
        self.assertEqual(robot_state.probe_adjusts_after(new, 'p300_single_gen2', None), both)
        self.assertIsNone(robot_state.probe_off_mm({'x': 0.0, 'y': 0.0}, old, 'p300_single_gen2'))


class TestScanner(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_shared_vector_signs_identically(self):
        self.assertEqual(scanner.sign_token(VECTOR_CLAIMS, VECTOR_SECRET), VECTOR_TOKEN)

    def test_minted_token_shape_and_verifies(self):
        tok = scanner.mint_scan_token('s3cret', 'ot2-b14-bridge', 'robot-b14', now=1790000000, jti='j1')
        head, body, _ = tok.split('.')
        import base64
        claims = json.loads(base64.urlsafe_b64decode(body + '=' * (-len(body) % 4)))
        self.assertEqual(list(claims), ['aud', 'robotId', 'deviceId', 'kinds', 'sub', 'iat', 'exp', 'jti'])
        self.assertEqual(claims['aud'], 'ot2-bridge')
        self.assertEqual(claims['kinds'], ['scan'])
        self.assertEqual(claims['exp'] - claims['iat'], 300)
        self.assertEqual(fakes.verify_token(tok, 's3cret', 'ot2-b14-bridge', 'scan', 1790000100), 200)
        self.assertEqual(fakes.verify_token(tok, 's3cret', 'ot2-b14-bridge', 'sweep', 1790000100), 403)
        self.assertEqual(fakes.verify_token(tok, 'wrong', 'ot2-b14-bridge', 'scan', 1790000100), 401)
        self.assertEqual(fakes.verify_token(tok, 's3cret', 'ot2-b14-bridge', 'scan', 1790000400), 401)

    def test_env_file(self):
        path = os.path.join(self.tmp, '.env')
        with open(path, 'w') as f:
            f.write('# c\nexport BRIDGE_TOKEN_SECRET = "abc def"\nBRIDGE_DEVICE_ID=ot2-b14-bridge\nBAD LINE\nX=\'q\'\n')
        env = scanner.read_env_file(path)
        self.assertEqual(env['BRIDGE_TOKEN_SECRET'], 'abc def')
        self.assertEqual(env['BRIDGE_DEVICE_ID'], 'ot2-b14-bridge')
        self.assertEqual(env['X'], 'q')
        self.assertEqual(scanner.read_env_file(os.path.join(self.tmp, 'missing')), {})

    def test_scan_through_fake_bridge(self):
        path = os.path.join(self.tmp, '.env')
        with open(path, 'w') as f:
            f.write('BRIDGE_TOKEN_SECRET=bridge-secret\nBRIDGE_DEVICE_ID=ot2-b14-bridge\nBRIDGE_ROBOT_ID=robot-b14\n')
        bridge = fakes.FakeBridge()
        bridge.barcodes = ['CART-9']
        router = fakes.Router(**{fakes.BRIDGE_URL: bridge})
        s = scanner.BridgeScanner(path, http=router, base_url=fakes.BRIDGE_URL)
        self.assertTrue(s.available())
        self.assertEqual(s.scan(2000, 'ctx'), 'CART-9')
        self.assertEqual(s.scan(2000), '')  # empty read -> ''
        self.assertEqual(bridge.calls[1][2], {'source': 'wax_filling', 'contextRef': 'ctx'})
        bridge.down = True
        self.assertEqual(s.scan(2000), '')
        self.assertFalse(s.available())
        # Wrong secret: the bridge refuses (401) and the scan reads ''
        bridge.down = False
        bridge.secret = 'other'
        bridge.barcodes = ['CART-10']
        self.assertEqual(s.scan(2000), '')


class TestTipTracker(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def tracker(self, content=None):
        t = TipTracker(96, data_dir=self.tmp, hostname='h')
        if content is not None:
            with open(t.path, 'w') as f:
                f.write(content)
        return t

    def saved(self, t):
        with open(t.path) as f:
            return json.load(f)

    def test_same_file_and_shape_as_py(self):
        t = self.tracker()
        self.assertEqual(os.path.basename(t.path), 'tip_tracker_h.json')
        t.save(7)
        self.assertEqual(self.saved(t), {'next_tip_index': 7, 'hostname': 'h'})

    def test_reagent_file(self):
        """0.7.0: the reagent .py's own file, beside the wax one."""
        t = TipTracker(96, data_dir=self.tmp, hostname='h', kind='reagent')
        self.assertEqual(os.path.basename(t.path), 'tip_tracker_reagent_h.json')
        t.save(7)
        self.assertEqual(self.tracker().load(), 0)
        self.assertEqual(t.load(), 7)

    def test_load_semantics(self):
        self.assertEqual(self.tracker().load(), 0)                                   # missing
        self.assertEqual(self.tracker('{"next_tip_index": 12}').load(), 12)
        self.assertEqual(self.tracker('{"next_tip_index": 96}').load(), 0)            # out of range
        self.assertEqual(self.tracker('{"next_tip_index": -1}').load(), 0)
        self.assertEqual(self.tracker('garbage').load(), 0)                          # unreadable

    def test_start_rules(self):
        t = self.tracker('{"next_tip_index": 20}')
        self.assertEqual(t.start(True, 30, False), 0)
        self.assertEqual(self.saved(t)['next_tip_index'], 0)
        t = self.tracker('{"next_tip_index": 20}')
        self.assertEqual(t.start(False, 5, True), 5)                                 # exact: even behind the tracker
        self.assertEqual(self.saved(t)['next_tip_index'], 5)
        t = self.tracker('{"next_tip_index": 20}')
        self.assertEqual(t.start(False, 30, False), 30)                              # max(tracker, first)
        t = self.tracker('{"next_tip_index": 20}')
        self.assertEqual(t.start(False, 5, False), 20)
        self.assertEqual(self.saved(t)['next_tip_index'], 20)
        t = self.tracker('{"next_tip_index": 20}')
        self.assertEqual(t.start(False, -1, False), 20)                              # not sent
        t = self.tracker('{"next_tip_index": 20}')
        self.assertEqual(t.start(False, 96, True), 20)                               # out of range: ignored

    def test_consume_and_exhaust(self):
        t = self.tracker('{"next_tip_index": 95}')
        t.start(False, 0, False)
        self.assertEqual(t.consume(), 95)
        self.assertEqual(self.saved(t)['next_tip_index'], 96)
        self.assertTrue(t.exhausted())
        t.reset_after_refill()
        self.assertEqual(self.saved(t)['next_tip_index'], 0)


class Ops(object):
    def __init__(self, fail_pause=False, ser=None):
        self.log = []
        self.tip = True
        self.pauses = []
        self.ser = ser

    def lift(self):
        self.log.append(('lift',))

    def move(self, x, y, z, direct, speed):
        self.log.append(('move', x, y, z, direct, speed))
        if self.ser is not None:
            self.ser.moved({'x': x, 'y': y, 'z': z})

    def pause(self, reason):
        self.pauses.append(reason)

    def has_tip(self):
        return self.tip

    def drop_tip(self):
        self.log.append(('drop',))
        self.tip = False

    def pick_up_next(self):
        self.log.append(('pick',))
        self.tip = True

    def comment(self, text):
        self.log.append(('comment', text))


STEP = {'id': 'p', 'type': 'probeTip', 'calibrator': {'x': 125.181, 'y': 173.247, 'z': 34.491}, 'maxAdjust': 4.0,
        'retryWithFreshTip': True, 'enabled': True}


def py_shift_after(k):
    """The .py's float accumulation: shift starts at 0.1 and gains 0.1 per move."""
    shift = 0.1
    for _ in range(k):
        shift += 0.1
    return shift


def with_ser(probes, **kw):
    ser = fakes.FakeSerial(probes=probes, **kw)
    return Ops(ser=ser), ser


def fine_only_sweep(ops, ser, byte, at, reenter):
    """The .py's own sweep (0.1 mm steps, a read after each, LAST_READ reads): the reference."""
    n = 0
    while n < probe_mod.LAST_READ:
        n += 1
        ops.move(*at(n))
        if probe_mod._tripped(ser, byte):
            return n
    return None


def sweeps(ops):
    return [m for m in ops.log if m[0] == 'move' and m[5] == probe_mod.STEP_SPEED]


class TestProbe(unittest.TestCase):
    def test_probe_once_moves_and_adjust(self):
        ops, ser = with_ser([(12, 15)])
        adj, ok, why = probe_once(ops, ser, 125.181, 173.247, 34.491, (0.4, -0.2), 4.0)
        self.assertTrue(ok, why)
        self.assertEqual(adj, {'x': round(0.4 - py_shift_after(12), 1), 'y': round(-0.2 - py_shift_after(15), 1)})
        moves = [m for m in ops.log if m[0] == 'move']
        self.assertEqual(ops.log[0], ('lift',))
        self.assertEqual(moves[0], ('move', 125.181, 173.247, 34.491, False, None))
        x0 = 125.181 - 0.6
        self.assertEqual(moves[1][1:], (x0, 173.247 - 6.5, 34.491, True, 20))
        # X: coarse 10, 20 (trips), back to 10, fine 11 and 12 (trips): the .py's own coordinates
        xs = moves[2:7]
        self.assertTrue(all(m[4] is True and m[5] == 5 for m in xs))
        self.assertEqual([m[1] for m in xs], [x0 - py_shift_after(n - 1) for n in (10, 20, 10, 11, 12)])
        self.assertEqual(moves[7][1:], (125.181 + 8.829, 173.247 - 7.5, 34.491, True, 20))
        # Y: coarse 10, 20 (trips), back to 10, fine 11..15
        ys = moves[8:16]
        self.assertEqual([m[2] for m in ys], [173.247 - 7.5 - py_shift_after(n - 1) for n in (10, 20, 10, 11, 12, 13, 14, 15)])
        self.assertEqual(len(moves), 17)
        # off the switches, then one Z-only home: no rise to z_cal + 20 first
        self.assertEqual(moves[-1][1:], (127.181, 174.247, 34.491, True, 20))
        self.assertEqual(ops.log[-2:], [moves[-1], ('lift',)])
        self.assertEqual(ser.writes, [b'X', b'X', b'Y', b'Y'])

    def test_same_adjust_as_the_fine_only_search(self):
        """Every trip point in range, both baselines' signs, bounce and a sticky switch:
        the coarse-to-fine search reports exactly what the .py's 0.1 mm search reports."""
        for k in list(range(1, 50)) + [50, None]:
            for base in ((0.4, -0.2), (-4.5, 1.2), (0.05, 0.15)):
                for kw in ({}, {'bounce': 2}, {'release_mm': 0.35}, {'release_mm': 1.2, 'bounce': 1}):
                    ops, ser = with_ser([(k, k)], **kw)
                    got = probe_once(ops, ser, 59.0, 204.0, 26.0, base, 9.0)
                    real = probe_mod.sweep
                    try:
                        probe_mod.sweep = fine_only_sweep
                        ref_ops, ref_ser = with_ser([(k, k)], **kw)
                        want = probe_once(ref_ops, ref_ser, 59.0, 204.0, 26.0, base, 9.0)
                    finally:
                        probe_mod.sweep = real
                    self.assertEqual(got, want, 'k=%s base=%s %s' % (k, base, kw))
                    # every sweep move is on the .py's grid and never past its last step
                    for m in sweeps(ops):
                        self.assertTrue(59.0 - 0.6 - py_shift_after(48) - 1e-9 <= m[1] <= 59.0 + 8.829 + 1e-9)
                        self.assertTrue(m[2] >= 204.0 - 7.5 - py_shift_after(48) - 1e-9)

    def test_move_counts_b07_case(self):
        """B07 run 2TLNEYG9TCQsC18SOjrEi: X tripped on read 22, Y on read 25 (adjust -6.8, -1.4 from baseline -4.5, 1.2)."""
        ops, ser = with_ser([(22, 25)])
        adj, ok, why = probe_once(ops, ser, 59.0, 204.0, 26.0, (-4.5, 1.2), 9.0)
        self.assertEqual(adj, {'x': -6.8, 'y': -1.4})
        # X: 10, 20, 30 | back 20 | 21, 22   Y: 10, 20, 30 | back 20 | 21..25
        self.assertEqual(len(sweeps(ops)), 6 + 9)
        self.assertEqual(ops.log.count(('lift',)), 2)
        self.assertEqual(len([m for m in ops.log if m[0] == 'move']), 1 + 1 + 15 + 1 + 1)
        # The .py: 22 + 25 steps, 3 moves around them, 2 exit moves, 2 lifts
        ref_ops, ref_ser = with_ser([(22, 25)])
        real = probe_mod.sweep
        try:
            probe_mod.sweep = fine_only_sweep
            self.assertEqual(probe_once(ref_ops, ref_ser, 59.0, 204.0, 26.0, (-4.5, 1.2), 9.0)[0], adj)
        finally:
            probe_mod.sweep = real
        self.assertEqual(len(sweeps(ref_ops)), 47)

    def test_first_coarse_step_trips(self):
        ops, ser = with_ser([(3, 7)])
        adj, ok, why = probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 4.0)
        self.assertTrue(ok, why)
        self.assertEqual(adj, {'x': round(-py_shift_after(3), 1), 'y': round(-py_shift_after(7), 1)})
        xs = [m[1] for m in sweeps(ops)][:5]
        x0 = 125.0 - 0.6
        # coarse 10 trips, back to the start point itself, then the .py's walk 1, 2, 3
        self.assertEqual(xs, [x0 - py_shift_after(9), x0, x0 - 0.1, x0 - py_shift_after(1), x0 - py_shift_after(2)])

    def test_trip_on_first_fine_step_is_checked_once_more(self):
        """Read 21 trips: the fine search trips on its first step after backing off to 20, so it
        backs off to 10 and searches again, to make sure the switch had opened."""
        ops, ser = with_ser([(21, 1)])
        adj, ok, why = probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 4.0)
        self.assertEqual(adj['x'], round(-py_shift_after(21), 1))
        x0 = 125.0 - 0.6
        steps = [round((x0 - m[1]) * 10) for m in sweeps(ops) if m[2] == 173.0 - 6.5]
        self.assertEqual(steps, [10, 20, 30, 20, 21, 10] + list(range(11, 22)))

    def test_sticky_switch_still_reports_the_true_trip(self):
        # The switch opens only 1.2 mm behind where it closed: backing off 1.0 mm leaves it closed.
        ops, ser = with_ser([(25, 25)], release_mm=1.2)
        adj, ok, why = probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 4.0)
        self.assertTrue(ok, why)
        self.assertEqual(adj, {'x': round(-py_shift_after(25), 1), 'y': round(-py_shift_after(25), 1)})

    def test_bounce_bytes_are_dropped_on_rearm(self):
        ops, ser = with_ser([(25, 25)], bounce=3)
        adj, ok, why = probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 4.0)
        self.assertEqual(adj, {'x': round(-py_shift_after(25), 1), 'y': round(-py_shift_after(25), 1)})
        self.assertEqual(len(sweeps(ops)), 2 * (3 + 1 + 5))

    def test_trip_beyond_the_last_coarse_step(self):
        ops, ser = with_ser([(47, 1)])
        adj, ok, why = probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 9.0)
        self.assertEqual(adj['x'], round(-py_shift_after(47), 1))
        x0 = 125.0 - 0.6
        steps = [round((x0 - m[1]) * 10) for m in sweeps(ops) if m[2] == 173.0 - 6.5]
        self.assertEqual(steps, [10, 20, 30, 40, 41, 42, 43, 44, 45, 46, 47])

    def test_x_never_reached(self):
        ops, ser = with_ser([(None, 3)])
        adj, ok, why = probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 4.0)
        self.assertFalse(ok)
        self.assertEqual(why, 'X limit switch not reached within 5mm')
        x0 = 125.0 - 0.6
        # coarse 10..40, then 0.1 mm to the .py's last read (49); never past it; no Y sweep
        steps = [round((x0 - m[1]) * 10) for m in sweeps(ops)]
        self.assertEqual(steps, [10, 20, 30, 40] + list(range(41, 50)))
        # the .py's adjust for a miss: its shift ran on to 5.1
        self.assertEqual(adj['x'], round(0 - py_shift_after(50), 1))

    def test_read_49_is_the_last_read(self):
        ops, ser = with_ser([(49, 1)])
        self.assertTrue(probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 9.0)[1])
        ops, ser = with_ser([(50, 1)])
        self.assertEqual(probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 9.0)[2], 'X limit switch not reached within 5mm')

    def test_exceeds_max_adjust(self):
        ops, ser = with_ser([(45, 2)])
        adj, ok, why = probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 4.0)
        self.assertFalse(ok)
        self.assertIn('exceeds max_tip_adjust', why)
        self.assertEqual(adj['x'], -4.6)

    def test_serial_write_fails_on_rearm(self):
        ops, ser = with_ser([(25, 25)])
        writes = []

        def write(data):
            writes.append(data)
            if len(writes) >= 2:
                raise IOError('gone')
            fakes.FakeSerial.write(ser, data)
        ser.write = write
        adj, ok, why = probe_once(ops, ser, 125.0, 173.0, 34.0, (0, 0), 4.0)
        self.assertEqual((ok, why), (False, 'serial write failed (X)'))

    def test_no_tip_pause_then_ok(self):
        ops, ser = with_ser([(None, None), (10, 10)])
        adj = calibrate_tip(ops, ser, STEP, (0, 0))
        self.assertEqual(ops.pauses, ['No Tip Detected'])
        hover = [m for m in ops.log if m[0] == 'move' and m[3] == 34.491 + 60]
        self.assertEqual(hover, [('move', 127.181, 174.247, 34.491 + 60, False, 20)])
        self.assertEqual(adj['x'], round(0 - py_shift_after(10), 1))
        self.assertNotIn(('drop',), ops.log)

    def test_reject_then_fresh_tip(self):
        ops, ser = with_ser([(45, 2), (10, 11)])
        adj = calibrate_tip(ops, ser, STEP, (0, 0))
        i = ops.log.index(('drop',))
        self.assertEqual(ops.log[i - 1], ('lift',))
        self.assertEqual(ops.log[i + 1:i + 3], [('lift',), ('pick',)])
        self.assertEqual(adj['y'], round(0 - py_shift_after(11), 1))

    def test_rejected_twice_fails_with_py_message(self):
        ops, ser = with_ser([(45, 2), (46, 2)])
        with self.assertRaises(ProbeRejected) as cm:
            calibrate_tip(ops, ser, STEP, (0, 0))
        self.assertIn('Tip calibration REJECTED twice', str(cm.exception))

    def test_no_retry_when_disabled(self):
        step = dict(STEP, retryWithFreshTip=False)
        ops, ser = with_ser([(45, 2)])
        with self.assertRaises(ProbeRejected):
            calibrate_tip(ops, ser, step, (0, 0))
        self.assertNotIn(('pick',), ops.log)

    def test_disabled_probe(self):
        ops = Ops()
        self.assertEqual(calibrate_tip(ops, None, dict(STEP, enabled=False), (0, 0)), {'x': 0.0, 'y': 0.0})
        self.assertFalse([m for m in ops.log if m[0] in ('move', 'lift')])


class TestCalibratorDiscovery(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_finds_and_remembers_port(self):
        opened = []

        class Silent(fakes.FakeSerial):
            def write(self, data):
                pass

        def open_serial(port):
            opened.append(port)
            return fakes.FakeSerial() if port == '/dev/ttyACM1' else Silent()

        c = Calibrator(data_dir=self.tmp, hostname='h', open_serial=open_serial,
                       list_ports=lambda: ['/dev/ttyACM0', '/dev/ttyACM1'], scanner_link=None, sleep=lambda s: None)
        self.assertIsNotNone(c.find(wait_s=0))
        self.assertEqual(opened, ['/dev/ttyACM0', '/dev/ttyACM1'])
        self.assertEqual(c.remembered_port(), '/dev/ttyACM1')
        opened.clear()
        c2 = Calibrator(data_dir=self.tmp, hostname='h', open_serial=open_serial,
                        list_ports=lambda: ['/dev/ttyACM0', '/dev/ttyACM1'], scanner_link=None, sleep=lambda s: None)
        c2.find(wait_s=0)
        self.assertEqual(opened, ['/dev/ttyACM1'])  # the remembered port first

    def test_not_found(self):
        c = Calibrator(data_dir=self.tmp, hostname='h', open_serial=lambda p: (_ for _ in ()).throw(IOError('busy')),
                       list_ports=lambda: ['/dev/ttyACM0'], scanner_link=None, sleep=lambda s: None)
        self.assertIsNone(c.find(wait_s=0))

    def test_baseline_parse(self):
        self.assertEqual(parse_baseline(b'0.4:-1.2\r\n'), (0.4, -1.2))
        self.assertEqual(parse_baseline(b'x 3 : 4'), (3.0, 4.0))
        with self.assertRaises(ValueError):
            parse_baseline(b'nothing')


class TestJournal(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_append_reload_and_batches(self):
        j = journal_mod.Journal(self.tmp, 'run-7')
        j.append('runner', None, 'run_state', True, {'state': 'preflight', 'runId': 'run-7'})
        for i in range(449):
            j.append('ot2', 's%d' % i, 'note', True, {'text': str(i)})
        self.assertEqual([e['seq'] for e in j.events[:3]], [1, 2, 3])
        bims = fakes.FakeBims()
        router = fakes.Router(**{fakes.BIMS_URL: bims})
        from bims import BimsClient
        up = journal_mod.Uploader(BimsClient(fakes.BIMS_URL, 'agent-key', 'dev', http=router))
        up.add(j)
        bims.down = True
        self.assertFalse(up.upload_once())
        self.assertIs(up.bims_up, False)
        self.assertGreater(up._retry_at, 0)
        bims.down = False
        while up.upload_once():
            pass
        self.assertEqual(bims.batches, [200, 200, 50])
        self.assertEqual(len(bims.all_events('run-7')), 450)
        self.assertEqual(j.uploaded, 450)
        j.close()
        # Reopen: the seq carries on, nothing is pending
        j2 = journal_mod.Journal(self.tmp, 'run-7')
        self.assertEqual(j2.next_seq, 451)
        self.assertFalse(j2.has_pending())
        j2.close()

    def test_recover_after_restart(self):
        j = journal_mod.Journal(self.tmp, 'run-8')
        j.append('runner', None, 'run_state', True, {'state': 'preflight', 'runId': 'run-8'})
        j.append('runner', None, 'run_state', True, {'state': 'running', 'runId': 'run-8'})
        j.mark_uploaded(1)
        j.close()
        done = journal_mod.Journal(self.tmp, 'run-9')
        done.append('runner', None, 'run_state', True, {'state': 'completed', 'runId': 'run-9'})
        done.mark_uploaded(1)
        done.close()
        with open(j.path, 'a') as f:
            f.write('{"seq": 3, "torn')  # a power cut mid-line
        pending = journal_mod.recover(self.tmp)
        self.assertEqual([p.run_id for p in pending], ['run-8'])
        rec = pending[0]
        self.assertEqual(rec.last_state(), 'failed')
        self.assertEqual(rec.events[-1]['detail']['reason'], 'Runner Restarted')
        self.assertEqual([e['seq'] for e in rec.pending()], [2, 3])
        rec.close()


class TestJournalRecovery(unittest.TestCase):
    """Review fixes: head-of-line blocking, seq reuse after a power cut, the
    maintenance run left after an unclean exit, pruning, repeat assignments."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _uploader(self, bims):
        from bims import BimsClient
        router = fakes.Router(**{fakes.BIMS_URL: bims})
        return journal_mod.Uploader(BimsClient(fakes.BIMS_URL, 'agent-key', 'dev', http=router))

    def test_a_rejected_journal_never_holds_back_the_live_run(self):
        old = journal_mod.Journal(self.tmp, 'Aold')
        old.append('runner', None, 'run_state', True, {'state': 'preflight', 'runId': 'Aold'})
        new = journal_mod.Journal(self.tmp, 'Znew')
        new.append('runner', None, 'run_state', True, {'state': 'preflight', 'runId': 'Znew'})
        bims = fakes.FakeBims()
        bims.reject['Aold'] = 404
        up = self._uploader(bims)
        up.add(old)
        up.add(new)
        self.assertTrue(up.upload_once())
        self.assertEqual(len(bims.all_events('Znew')), 1)
        self.assertFalse(new.has_pending())
        # Parked: renamed out of the recover glob, dropped from the uploader
        self.assertEqual(up.parked, ['Aold'])
        self.assertTrue(os.path.exists(old.path + journal_mod.REJECTED_SUFFIX))
        new.close()
        recovered = journal_mod.recover(self.tmp)
        self.assertNotIn('Aold', [j.run_id for j in recovered])
        for j in recovered:
            j.close()

    def test_a_failing_journal_backs_off_alone(self):
        a = journal_mod.Journal(self.tmp, 'run-a')
        a.append('runner', None, 'note', True, {'text': 'x'})
        b = journal_mod.Journal(self.tmp, 'run-b')
        b.append('runner', None, 'note', True, {'text': 'y'})
        bims = fakes.FakeBims()
        bims.reject['run-a'] = 500   # not permanent: retried later
        up = self._uploader(bims)
        up.add(a)
        up.add(b)
        self.assertTrue(up.upload_once(respect_backoff=True))
        self.assertFalse(b.has_pending())
        self.assertTrue(a.has_pending())
        self.assertFalse(up.upload_once(respect_backoff=True))   # a is backing off
        self.assertEqual(up.parked, [])
        a.close()
        b.close()

    def test_live_journal_goes_first(self):
        up = journal_mod.Uploader(None)
        a = journal_mod.Journal(self.tmp, 'run-a')
        b = journal_mod.Journal(self.tmp, 'run-b')
        up.add(a)
        up.add(b, first=True)
        self.assertEqual([j.run_id for j in up._journals], ['run-b', 'run-a'])
        a.close()
        b.close()

    def test_power_cut_never_reuses_an_accepted_seq(self):
        j = journal_mod.Journal(self.tmp, 'run-p')
        j.append('runner', None, 'run_state', True, {'state': 'preflight', 'runId': 'run-p'})
        for i in range(4):
            j.append('ot2', 's%d' % i, 'note', True, {'text': str(i)})
        j.mark_uploaded(5)
        j.close()
        with open(j.path, 'r') as f:
            lines = f.read().splitlines()
        with open(j.path, 'w') as f:
            f.write('\n'.join(lines[:3]) + '\n' + lines[3][:12])   # 3 lines and a torn fragment
        pending = journal_mod.recover(self.tmp)
        self.assertEqual([p.run_id for p in pending], ['run-p'])
        rec = pending[0]
        self.assertEqual(rec.events[-1]['seq'], 6)
        self.assertEqual([e['seq'] for e in rec.pending()], [6])
        rec.close()
        again = journal_mod.Journal(self.tmp, 'run-p')
        self.assertEqual(again.last_state(), 'failed')   # the Runner Restarted line is readable
        again.close()

    def test_recover_deletes_the_left_maintenance_run(self):
        from robot import Robot
        robot_fake = fakes.FakeRobot()
        robot_fake.run_id = 'mrun-9'
        robot = Robot(fakes.ROBOT_URL, http=fakes.Router(**{fakes.ROBOT_URL: robot_fake}))
        j = journal_mod.Journal(self.tmp, 'run-m')
        j.append('runner', None, 'run_state', True, {'state': 'preflight', 'runId': 'run-m'})
        j.append('runner', None, 'note', True, {'text': 'Maintenance Run Created', 'robotRunId': 'mrun-9'})
        j.close()
        done = journal_mod.Journal(self.tmp, 'run-d')
        done.append('runner', None, 'note', True, {'text': 'Maintenance Run Created', 'robotRunId': 'mrun-1'})
        done.append('runner', None, 'note', True, {'text': 'Maintenance Run Deleted', 'robotRunId': None})
        done.append('runner', None, 'run_state', True, {'state': 'completed', 'runId': 'run-d'})
        done.mark_uploaded(3)
        done.close()
        pending = journal_mod.recover(self.tmp, robot=robot)
        self.assertEqual(robot_fake.deleted, ['mrun-9'])
        self.assertTrue([e for e in pending[0].events if (e.get('detail') or {}).get('text') == 'Maintenance Run Deleted After Restart'])
        for p in pending:
            p.close()

    def test_whole_run_journals_its_maintenance_run(self):
        from harness import Harness
        h = Harness(programs.build(carts=1), barcodes=['C1'])
        try:
            self.assertEqual(h.run(), 'completed')
            ids = [e['detail']['robotRunId'] for e in h.events('note') if 'robotRunId' in e['detail']]
            self.assertEqual(ids, ['mrun-1', None])
        finally:
            h.cleanup()

    def test_done_journals_are_pruned(self):
        j = journal_mod.Journal(self.tmp, 'run-old')
        j.append('runner', None, 'run_state', True, {'state': 'completed', 'runId': 'run-old'})
        j.mark_uploaded(1)
        j.close()
        k = journal_mod.Journal(self.tmp, 'run-new')
        k.append('runner', None, 'run_state', True, {'state': 'completed', 'runId': 'run-new'})
        k.mark_uploaded(1)
        k.close()
        old = os.path.getmtime(j.path) - journal_mod.KEEP_DONE_S - 60
        os.utime(j.path, (old, old))
        journal_mod.recover(self.tmp)
        self.assertFalse(os.path.exists(j.path))
        self.assertFalse(os.path.exists(j.state_path))
        self.assertTrue(os.path.exists(k.path))

    def _runner(self):
        import runner
        robot, arm_fake, bims = fakes.FakeRobot(), fakes.FakeArm(), fakes.FakeBims()
        router = fakes.Router(**{fakes.ROBOT_URL: robot, fakes.ARM_URL: arm_fake, fakes.BIMS_URL: bims})
        cfg = {'BIMS_BASE_URL': fakes.BIMS_URL, 'BIMS_AGENT_API_KEY': 'agent-key', 'ROBOT_ARM_API_KEY': 'arm-key',
               'RUNNER_DEVICE_ID': 'ot2-b14-steprunner', 'OT2_BASE_URL': fakes.ROBOT_URL, 'ARM_PI_URL': fakes.ARM_URL,
               'JOURNAL_DIR': self.tmp, 'BRIDGE_ENV': '/nonexistent', 'DATA_DIR': self.tmp}
        return runner.Runner(cfg, http=router), bims

    def test_a_run_assigned_again_is_never_run_twice(self):
        r, bims = self._runner()
        j = journal_mod.Journal(self.tmp, 'run-5')
        j.append('runner', None, 'run_state', True, {'state': 'preflight', 'runId': 'run-5'})
        j.append('runner', None, 'run_state', True, {'state': 'completed', 'runId': 'run-5'})
        j.mark_uploaded(2)
        j.close()
        self.assertTrue(r.already_ran({'runId': 'run-5'}))
        self.assertTrue(r.already_ran({'runId': 'run-5'}))
        self.assertFalse(r.already_ran({'runId': 'run-6'}))
        # Its journal is sent again so BIMS applies what it missed
        self.assertTrue(r.uploader.upload_once())
        self.assertEqual(len(bims.all_events('run-5')), 2)
        r.uploader.forget_done()

    def test_heartbeat_reports_runs_with_pending_events(self):
        r, _ = self._runner()
        j = journal_mod.Journal(self.tmp, 'run-7')
        j.append('runner', None, 'run_state', True, {'state': 'completed', 'runId': 'run-7'})
        r.uploader.add(j)
        body = r.heartbeat_body()
        self.assertEqual(body['state'], 'idle')
        self.assertEqual(body['pendingRunIds'], ['run-7'])
        j.close()


class TestArmLinkDuringPlay(unittest.TestCase):
    def _arm(self, script):
        """script: list of 'down' / 'on' / 'off' answers to /sessions/active, one per poll."""
        from arm import ArmClient
        from http_util import HttpResponse
        t = [0.0]
        answers = list(script)

        def http(method, url, body=None, headers=None, timeout=5.0):
            a = answers.pop(0) if answers else 'off'
            t[0] += 5.0
            if a == 'down':
                raise LinkError('cable out')
            return HttpResponse(200, {}, {'active': {'run_id': 'r'} if a == 'on' else None})
        return ArmClient('http://arm', 'k', http=http, sleep=lambda s: None, clock=lambda: t[0])

    def test_link_down_time_never_counts_against_the_grace(self):
        arm = self._arm(['on'] + ['down'] * 20 + ['on', 'off'])   # 100 s with the cable out
        self.assertGreater(arm.wait_session_end(1.0), 100.0)

    def test_a_stop_while_the_link_is_down_ends_the_wait(self):
        from arm import ArmError
        arm = self._arm(['on'] + ['down'] * 50)
        with self.assertRaises(ArmError) as cm:
            arm.wait_session_end(1.0, stop=lambda: True)
        self.assertEqual(str(cm.exception), 'Arm Link Lost')

    def test_a_play_still_on_past_the_grace_fails(self):
        from arm import ArmError
        arm = self._arm(['on'] * 50)
        with self.assertRaises(ArmError) as cm:
            arm.wait_session_end(1.0)
        self.assertEqual(str(cm.exception), 'Arm Play Did Not End')


class TestCalibratorSkipsBridgeScanner(unittest.TestCase):
    def test_scanner_serial_port_from_the_bridge_env_is_never_opened(self):
        tmp = tempfile.mkdtemp()
        try:
            env = os.path.join(tmp, 'bridge.env')
            with open(env, 'w') as f:
                f.write('SCANNER_SERIAL_PORT=/dev/ttyACM0\n')
            opened = []

            def open_serial(port):
                opened.append(port)
                return fakes.FakeSerial()
            c = Calibrator(data_dir=tmp, hostname='h', open_serial=open_serial,
                           list_ports=lambda: ['/dev/ttyACM0', '/dev/ttyACM1'], scanner_link=None,
                           sleep=lambda s: None, bridge_env=env)
            self.assertIsNotNone(c.find(wait_s=0))
            self.assertEqual(opened, ['/dev/ttyACM1'])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class TestServiceUnit(unittest.TestCase):
    def test_missing_config_exit_is_not_restarted(self):
        with open(os.path.join(ROOT, 'ot2-step-runner.service')) as f:
            unit = f.read()
        self.assertIn('RestartPreventExitStatus=2', unit)


class TestWatchdog(unittest.TestCase):
    def test_lost_and_back_and_clock(self):
        from arm import ArmClient
        arm_fake = fakes.FakeArm()
        router = fakes.Router(**{fakes.ARM_URL: arm_fake})
        now = [1000.0]
        lost, back = [], []
        wd = ArmWatchdog(ArmClient(fakes.ARM_URL, 'arm-key', http=router), lost_ms=3000, on_lost=lost.append,
                         on_back=back.append, clock=lambda: now[0])
        arm_fake.link_clock = {'offset_ms': 12.5, 'rtt_ms': 2}
        self.assertTrue(wd.tick())
        self.assertTrue(wd.up)
        self.assertEqual(wd.clock_offset_ms, -12.5)
        arm_fake.down = True
        now[0] += 1.0
        self.assertFalse(wd.tick())
        self.assertEqual(lost, [])
        now[0] += 2.5
        wd.tick()
        self.assertEqual(len(lost), 1)
        self.assertFalse(wd.up)
        now[0] += 1
        wd.tick()
        self.assertEqual(len(lost), 1)  # once per loss
        arm_fake.down = False
        wd.tick()
        self.assertEqual(len(back), 1)

    def test_date_header_offset(self):
        from arm import ArmClient
        arm_fake = fakes.FakeArm()
        router = fakes.Router(**{fakes.ARM_URL: arm_fake})
        from email.utils import parsedate_to_datetime
        pi = parsedate_to_datetime(arm_fake.date).timestamp()
        wd = ArmWatchdog(ArmClient(fakes.ARM_URL, 'arm-key', http=router), clock=lambda: pi - 2.0)
        wd.tick()
        self.assertEqual(wd.clock_source, 'date')
        self.assertAlmostEqual(wd.clock_offset_ms, 2000.0)


class TestConfig(unittest.TestCase):
    def test_load_config(self):
        import runner
        tmp = tempfile.mkdtemp()
        try:
            path = os.path.join(tmp, '.env')
            with open(path, 'w') as f:
                f.write('BIMS_BASE_URL=https://bims\nBIMS_AGENT_API_KEY = k\nRUNNER_DEVICE_ID=ot2-b14-steprunner\n')
            cfg = runner.load_config(path, environ={'ROBOT_ARM_API_KEY': 'a', 'UNRELATED': 'x'})
            self.assertEqual(cfg['OT2_BASE_URL'], 'http://localhost:31950')
            self.assertEqual(cfg['JOURNAL_DIR'], '/data/ot2-step-runner')
            self.assertEqual(cfg['BIMS_AGENT_API_KEY'], 'k')
            self.assertEqual(cfg['ROBOT_ARM_API_KEY'], 'a')
            self.assertNotIn('UNRELATED', cfg)
            self.assertEqual(runner.missing_config(cfg), [])
            self.assertEqual(runner.missing_config({}), list(runner.REQUIRED))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_heartbeat_body(self):
        import runner
        robot, arm_fake, bims = fakes.FakeRobot(), fakes.FakeArm(), fakes.FakeBims()
        router = fakes.Router(**{fakes.ROBOT_URL: robot, fakes.ARM_URL: arm_fake, fakes.BIMS_URL: bims})
        cfg = {'BIMS_BASE_URL': fakes.BIMS_URL, 'BIMS_AGENT_API_KEY': 'agent-key', 'ROBOT_ARM_API_KEY': 'arm-key',
               'RUNNER_DEVICE_ID': 'ot2-b14-steprunner', 'OT2_BASE_URL': fakes.ROBOT_URL, 'ARM_PI_URL': fakes.ARM_URL,
               'JOURNAL_DIR': tempfile.mkdtemp(), 'BRIDGE_ENV': '/nonexistent', 'DATA_DIR': '/nonexistent'}
        try:
            r = runner.Runner(cfg, http=router)
            body = r.heartbeat_body()
            self.assertEqual(body['robot'], {'api_version': '8.7.0', 'system_version': 'v1.17.0',
                                             'robot_serial': 'OT2TEST', 'name': 'test-ot2'})
            self.assertEqual(body['state'], 'idle')
            self.assertTrue(body['armLink']['up'])
            self.assertEqual(body['deviceId'], 'ot2-b14-steprunner')
            r.bims.heartbeat(body)
            self.assertEqual(bims.heartbeats[0]['version'], body['version'])
        finally:
            shutil.rmtree(cfg['JOURNAL_DIR'], ignore_errors=True)


class TestArmReplayStart(unittest.TestCase):
    def _arm(self, body):
        from arm import ArmClient
        from http_util import HttpResponse
        return ArmClient('http://arm', 'k', http=lambda *a, **k: HttpResponse(409, {}, body))

    def test_409_preflight_failed_is_not_at_start_pose(self):
        from arm import ArmError
        arm = self._arm({'detail': {'preflight_failed': True, 'issues': ['servo 2 off by 80'], 'deltas': {}}})
        with self.assertRaises(ArmError) as cm:
            arm.replay_start('/recordings/x.jsonl')
        self.assertEqual(str(cm.exception), 'Arm Not At Start Pose')

    def test_409_session_active_is_arm_busy(self):
        from arm import ArmError
        arm = self._arm({'detail': 'a replay session is active - stop it first'})
        with self.assertRaises(ArmError) as cm:
            arm.replay_start('/recordings/x.jsonl')
        self.assertTrue(str(cm.exception).startswith('Arm Busy'))


if __name__ == '__main__':
    unittest.main()
