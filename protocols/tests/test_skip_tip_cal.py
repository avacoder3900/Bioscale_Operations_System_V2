"""Skip Tip Calibration Error in the stage .py (2026-12-09), without opentrons.

    python -I protocols/tests/test_skip_tip_cal.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_arm_stage_loop import FILES, _Params, load  # noqa: E402


def sweep(trip_at):
    """The .py's X sweep loop with a switch that answers `trip_at(shift)`:
    (reached, shift at exit, moves made)."""
    limit_reached = False
    shift = 0.1
    moves = 0
    while not limit_reached:
        moves += 1
        shift += 0.1
        if shift > 5:
            break
        limit_reached = trip_at(shift)
    return limit_reached, shift, moves


def check(m):
    # The stand-in gives back exactly the last real adjust, on the same moves a real tip makes.
    for offset, target in ((-4.5, -6.4), (1.2, -1.0), (0.0, -1.1), (-4.5, -4.7)):
        trip = m.stand_in_trip(offset, target)
        reached, shift, moves = sweep(lambda s: round(s, 1) >= trip - 1e-9)
        assert reached, (offset, target)
        assert round(offset - shift, 1) == target, (offset, target, shift)
        # a real switch at the same point: the same number of moves
        real = sweep(lambda s: s >= trip - 1e-6)
        assert real[2] == moves, (real, moves)
    # Out of the sweep's reach: clamped to the shifts it reads.
    assert m.stand_in_trip(-4.5, 3.0) == 0.2
    assert m.stand_in_trip(0.0, -9.0) == 5.0
    assert sweep(lambda s: round(s, 1) >= m.stand_in_trip(0.0, -9.0) - 1e-9)[0]
    # No earlier calibration: the adjust nearest 0.
    assert m.stand_in_trip(1.2, None) == 1.2
    print('ok: stand_in_trip')

    files = {
        'py': ({'adjust': {'x': -6.4, 'y': -1.0}, 'at': 1}, 100.0),
        'runner': ({'probeAdjust': {'x': -6.5, 'y': -1.3}, 'endState': 'failed'}, 200.0),
        'runner-none': ({'probeAdjust': None}, 300.0),
    }

    def read(path):
        if path not in files:
            raise FileNotFoundError(path)
        return files[path]

    assert m.last_real_tip_adjust(['py', 'runner'], read) == {'x': -6.5, 'y': -1.3}  # newest
    assert m.last_real_tip_adjust(['py', 'runner-none'], read) == {'x': -6.4, 'y': -1.0}
    assert m.last_real_tip_adjust(['missing'], read) is None
    print('ok: last_real_tip_adjust')

    p = _Params()
    m.add_parameters(p)
    d = p.by_name['skip_tip_cal_error']
    assert d['default'] is False, d
    print('ok: skip_tip_cal_error RTP')


def main():
    for k, v in FILES.items():
        check(load(v, 'skip_tip_' + k))
    src = open(FILES['production'], encoding='utf-8').read()
    # Every real calibration is kept; a stood-in one never is.
    assert src.count('_save_real_adjust(adj)') == 5, src.count('_save_real_adjust(adj)')  # the def + 4 real calibrations
    assert "limit_reached = _switch(b'X', shift)" in src and "limit_reached = _switch(b'Y', shift)" in src
    print('ok: Skip Tip Calibration Error')


if __name__ == '__main__':
    main()
