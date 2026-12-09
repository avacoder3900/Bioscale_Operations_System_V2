"""Unit test for the pure helpers in protocols/Reagent_Filling_GEN7_ArmStage.py
(twin of src/lib/robot-arm/stage-geometry.test.ts and reagent-dry-fill-plan.test.ts).

    python -I protocols/tests/test_arm_reagent_stage.py
"""
import importlib.util
import math
import os
import sys
import types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _stub(name, **attrs):
    m = types.ModuleType(name)
    for k, v in attrs.items():
        setattr(m, k, v)
    sys.modules[name] = m
    return m


class _Params:
    def __init__(self):
        self.by_name = {}

    def _add(self, **kw):
        self.by_name[kw['variable_name']] = kw

    add_int = add_float = add_bool = add_str = _add


def load(fname, modname):
    _stub('serial', Serial=object, SerialException=Exception)
    ot = _stub('opentrons')
    _stub('opentrons.protocol_api', Parameters=object, ProtocolContext=object, OFF_DECK=object())
    _stub('opentrons.types', Location=object, Point=object)
    ot.protocol_api = sys.modules['opentrons.protocol_api']
    ot.types = sys.modules['opentrons.types']
    spec = importlib.util.spec_from_file_location(modname, os.path.join(ROOT, fname))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def close(a, b, tol=1e-3):
    return abs(a - b) <= tol


def main():
    m = load('Reagent_Filling_GEN7_ArmStage.py', 'arm_reagent')
    wax = load('Wax_Filling_GEN7_ArmStage.py', 'arm_wax')
    X0, Y0, Z0 = 200.0, 100.0, 80.0

    t = m.stage_targets(X0, Y0, Z0)
    assert [n for n, _, _, _ in t] == ['X1', 'X3', 'X5', 'X7', 'W1', 'W3', 'W5', 'W7', 'V1', 'V3', 'V5', 'V7'], t
    by = {n: (x, y, z) for n, x, y, z in t}
    assert by['X1'] == (X0, Y0, Z0)
    assert close(by['X7'][0], X0 - 18) and close(by['V1'][1], Y0 - 18)

    # Every reagent well sits beside the wax hole it pairs with, at any rotation.
    for rot in (0.0, 90.0, 180.0, -90.0, 37.5):
        th = math.radians(rot)
        dx, dy = m.REAGENT_FROM_WAX
        ox = X0 + dx * math.cos(th) - dy * math.sin(th)
        oy = Y0 + dx * math.sin(th) + dy * math.cos(th)
        w = {n: (x, y) for n, x, y, _ in wax.stage_targets(X0, Y0, Z0, rot)}
        r = {n: (x, y) for n, x, y, _ in m.stage_targets(ox, oy, Z0, rot)}
        for rn, wn in (('X1', 'X2'), ('X3', 'X4'), ('W5', 'W6'), ('V7', 'V8')):
            ex = w[wn][0] + dx * math.cos(th) - dy * math.sin(th)
            ey = w[wn][1] + dx * math.sin(th) + dy * math.cos(th)
            assert close(r[rn][0], ex) and close(r[rn][1], ey), (rot, rn, r[rn], (ex, ey))

    # The typical procedure's numbers.
    assert m.plan_trips(3, 19) == [3]
    assert m.plan_trips(12, 19) == [10, 2]
    assert m.liquid_height(40) == 0.01
    assert close(m.liquid_height(250), 1.84)
    assert close(m.aspirate_depth_below_rim(107, 68.979, 1.5), 89 - 49.7)
    assert [(k, tube, col) for k, tube, col, _ in m.REAGENTS] == [('well_2', 'D3', '7'), ('well_3', 'D4', '5'), ('well_4', 'D5', '3'), ('well_5', 'D6', '1')]

    # The RTP surface BIMS relies on: the stage location, the loop, the per-well corrections.
    p = _Params()
    m.add_parameters(p)
    for name in ('arm_cart_x', 'arm_cart_y', 'arm_cart_z', 'arm_cart_rotation_deg', 'cartridges', 'arm_scan_x',
                 'dispense_depth', 'hole_01_dx', 'hole_12_dz', 'reagent', 'well_volume', 'z_cal', 'tiprack_offset_x', 'tuberack_offset_z'):
        assert name in p.by_name, name
    assert p.by_name['z_cal']['default'] == 40.8
    assert p.by_name['dispense_depth']['default'] == -2.0
    assert (p.by_name['dispense_depth']['minimum'], p.by_name['dispense_depth']['maximum']) == (-5.0, 3.0)
    assert 'wax' not in p.by_name and 'z_cal_p300' not in p.by_name
    print('ok: reagent stage geometry, recipe numbers and RTPs')


if __name__ == '__main__':
    main()
