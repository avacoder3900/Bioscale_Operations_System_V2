"""Hand-built Step Programs for the runner tests, laid out the way spec §6.1 /
§6.2 lays the arm wax line out (start-up, cart i fill/skip, wind-down; the arm's
grab / withdraw / fail plays). Every step type appears in at least one of them.
"""
import hashlib
import json

SCHEMA = 'bims.step-program/1'
TABLE = [[50, 3.80], [100, 4.15], [150, 5.65], [200, 6.57], [300, 7.71], [400, 9.90], [500, 11.10], [750, 15.01],
         [1000, 19.12], [1500, 26.33], [2000, 33.60], [2250, 37.06]]

P_HOME = [2048, 1500, 2600, 2100, 2048, 1800]
P_STAGE = [2300, 1700, 2400, 2000, 2048, 2200]


def tiprack_def():
    rows = 'ABCDEFGH'
    wells, ordering = {}, []
    for c in range(12):
        col = []
        for r in range(8):
            name = '%s%d' % (rows[r], c + 1)
            wells[name] = {'x': 14.38 + 9 * c, 'y': 74.24 - 9 * r, 'z': 5.0, 'depth': 39.2, 'shape': 'circular',
                           'diameter': 3.5, 'totalLiquidVolume': 20}
            col.append(name)
        ordering.append(col)
    return {'namespace': 'custom_beta', 'version': 1, 'schemaVersion': 2,
            'parameters': {'loadName': 'cosmasanddamian_96_tiprack_20ul', 'isTiprack': True, 'tipLength': 39.2},
            'cornerOffsetFromSlot': {'x': 0, 'y': 0, 'z': 0}, 'ordering': ordering, 'wells': wells}


def tuberack_def():
    wells = {}
    ordering = []
    for c, x in enumerate((20.0, 35.0, 50.0, 65.0)):
        col = []
        for r, y in zip('ABC', (70.0, 50.0, 30.0)):
            name = '%s%d' % (r, c + 1)
            wells[name] = {'x': x, 'y': y, 'z': 5.0, 'depth': 40.0, 'shape': 'circular', 'diameter': 10.0,
                           'totalLiquidVolume': 2000}
            col.append(name)
        ordering.append(col)
    return {'namespace': 'custom_beta', 'version': 1, 'schemaVersion': 2,
            'parameters': {'loadName': 'cosmas_and_damian_drybath_tuberack', 'isTiprack': False},
            'cornerOffsetFromSlot': {'x': 0, 'y': 0, 'z': 0}, 'ordering': ordering, 'wells': wells}


TUBE_OFFSET = {'x': 0.5, 'y': -0.3, 'z': 1.0}
CART = (200.0, 150.0, 100.0)
SCAN = {'x': 200.0, 'y': 140.0, 'z': 130.0 - 39.2}
CAL = {'x': 125.181, 'y': 173.247, 'z': 34.491}


class Builder(object):
    def __init__(self, carts=1, fluid='wax', chain=False, lift_mode='home', scan_source='ot2-scanner', extras=False,
                 lookahead=1, offline='pause', probe=True, retry=True, gate=1.6, remainder=11.5, safe_z=125.0, safe_min_y=0.0,
                 delays=None, prefetch=None, start_home=True, final_home=True, touch=None):
        self.n = carts
        # 0.3.12: the compiler (2026-12-08) drops the start Home and the final Home by default.
        self.start_home = start_home
        self.final_home = final_home
        self.touch = dict(touch or {})   # touchTip {'radius', 'speed'}
        self.prefetch = prefetch
        self.wax = fluid == 'wax'
        self.fluid = fluid
        self.chain = chain
        self.lift_mode = lift_mode
        self.scan_source = scan_source
        self.extras = extras
        self.lookahead = lookahead
        self.offline = offline
        self.probe = probe
        self.retry = retry
        self.gate = gate
        self.remainder = remainder
        self.safe_z = safe_z
        self.safe_min_y = safe_min_y   # safeTravelMinY (None = left out)
        self.delays = {'arriveSettle': 0.3, 'afterAspirate': 2.0, 'settle': 3.0}
        self.delays.update(delays or {})
        self.ids = set()
        self.holes = [('V%d' % (2 * (k + 1)), CART[0] - 6.0 * k, CART[1] - 18.0, CART[2]) for k in range(4)]
        self.batch = gate * 4
        self.av = self.batch + remainder

    def sid(self, s):
        assert s not in self.ids, s
        self.ids.add(s)
        return s

    def lift(self, base, arm_clear=False):
        st = {'id': self.sid(base), 'type': 'lift', 'label': 'Lift'}
        if self.lift_mode == 'safeHeight' and arm_clear:
            st['toZ'] = self.safe_z
        return st

    def tube_top(self, base, z=0.0):
        return {'id': self.sid(base), 'type': 'moveToWell', 'label': 'Tube Top', 'labware': 'tuberack', 'well': 'A3',
                'origin': 'top', 'offset': {'x': 0, 'y': 0, 'z': z}}

    def delay(self, base, key):
        return {'id': self.sid('%s.delay.%s' % (base, key)), 'type': 'delay', 'label': 'Delay', 'seconds': self.delays[key]}

    def settle(self, base):
        if not self.wax:
            return []
        return [self.tube_top(base + '.settle.top', -2.3), self.delay(base + '.settle', 'settle'),
                {'id': self.sid(base + '.settle.touch'), 'type': 'touchTip', 'label': 'Touch Tip', 'labware': 'tuberack',
                 'well': 'A3', 'vOffset': -2.3, **self.touch},
                {'id': self.sid(base + '.settle.drip'), 'type': 'dispenseToWell', 'label': 'Drip Back', 'volume': 0.25,
                 'flowRate': 3.78, 'labware': 'tuberack', 'well': 'A3', 'origin': 'top',
                 'offset': {'x': 0, 'y': 0, 'z': 0}, 'draw': True}]

    def aspirate(self, base):
        out = [{'id': self.sid(base + '.aspirate'), 'type': 'aspirate', 'label': 'Aspirate', 'volume': self.av,
                'flowRate': 7.56, 'well': 'A3', 'depth': 'tubeModel', 'draw': self.wax}]
        if self.wax:
            out.append(self.delay(base, 'afterAspirate'))
        return out + self.settle(base)

    def park(self, base):
        return {'id': self.sid(base + '.park'), 'type': 'park', 'label': 'Park', 'well': 'A3', 'remainder': self.remainder}

    def park_for(self, base, i, clear_of=None, load=True):
        out = [self.lift(base + '.lift'), self.tube_top(base + '.tube')]
        if clear_of is not None:
            out.append({'id': self.sid(base + '.clear'), 'type': 'signal', 'label': 'Clear', 'name': 'clear:%d' % clear_of})
        if load and i <= self.n:
            out += self.aspirate(base)
        out.append(self.park(base))
        return out

    def fill(self, i):
        base = 'ot2.c%d.fill' % i
        out = self.settle(base + '.b1')
        for k, (name, x, y, z) in enumerate(self.holes):
            h = '%s.b1.h%d' % (base, k + 1)
            if k == 0:
                out.append(self.lift(h + '.lift', arm_clear=True))
                out.append({'id': self.sid(h + '.arrive'), 'type': 'move', 'label': 'Arrive %s' % name,
                            'to': {'x': x, 'y': y, 'z': z + 5}, 'applyAdjust': True, 'direct': False, 'zone': 'stage'})
                out.append(self.delay(h, 'arriveSettle'))
            else:
                out.append({'id': self.sid(h + '.hop'), 'type': 'move', 'label': 'Hop %s' % name,
                            'to': {'x': x, 'y': y, 'z': z + 5}, 'applyAdjust': True, 'direct': True, 'zone': 'stage'})
            out.append({'id': self.sid(h + '.down'), 'type': 'move', 'label': 'Down %s' % name,
                        'to': {'x': x, 'y': y, 'z': z + 1.0}, 'applyAdjust': True, 'direct': True, 'zone': 'stage'})
            out.append({'id': self.sid(h + '.dispense'), 'type': 'dispense', 'label': 'Dispense %s' % name,
                        'volume': self.gate, 'flowRate': 2.457, 'draw': self.wax, 'hole': name, 'cart': i})
        out.append(self.lift(base + '.b1.end', arm_clear=True))
        out.append({'id': self.sid(base + '.filled'), 'type': 'signal', 'label': 'Filled', 'name': 'filled:%d' % i})
        if self.wax:
            out.append({'id': self.sid(base + '.b1.blowout'), 'type': 'blowOut', 'label': 'Blow Out', 'labware': 'tuberack',
                        'well': 'A3', 'flowRate': 7.56, 'draw': True})
        out.append({'id': self.sid(base + '.outcome'), 'type': 'cartOutcome', 'label': 'Filled', 'cart': i, 'outcome': 'filled'})
        out += self.park_for('ot2.c%d.next' % i, i + 1, clear_of=i)
        return out

    def skip(self, i):
        base = 'ot2.c%d.skip' % i
        return ([{'id': self.sid(base + '.outcome'), 'type': 'cartOutcome', 'label': 'Skipped', 'cart': i, 'outcome': 'skipped'}]
                + self.park_for(base, i + 1, clear_of=i, load=False))

    def ot2(self):
        steps = ([{'id': self.sid('ot2.start.home'), 'type': 'home', 'label': 'Home'}] if self.start_home else []) + [
                 self.lift('ot2.start.lift'),
                 {'id': self.sid('ot2.start.pick'), 'type': 'pickUpTip', 'label': 'Pick Up Tip', 'well': 'next'},
                 {'id': self.sid('ot2.start.probe'), 'type': 'probeTip', 'label': 'Probe Tip', 'calibrator': dict(CAL),
                  'maxAdjust': 4.0, 'retryWithFreshTip': self.retry, 'enabled': self.probe},
                 {'id': self.sid('ot2.start.calibrated'), 'type': 'signal', 'label': 'Calibrated', 'name': 'calibrated'}]
        steps += self.park_for('ot2.start.park1', 1)
        for i in range(1, self.n + 1):
            c = 'ot2.c%d' % i
            steps += [{'id': self.sid(c + '.wait'), 'type': 'waitFor', 'label': 'Wait On Stage', 'name': 'onStage:%d' % i,
                       'timeoutS': 60},
                      self.lift(c + '.scan.lift', arm_clear=True),
                      {'id': self.sid(c + '.scan.move'), 'type': 'move', 'label': 'Scan Position', 'to': dict(SCAN),
                       'direct': False, 'zone': 'scan'},
                      {'id': self.sid(c + '.scan'), 'type': 'scanBarcode', 'label': 'Scan', 'cart': i,
                       'source': self.scan_source, 'timeoutMs': 3000},
                      {'id': self.sid(c + '.check'), 'type': 'checkCart', 'label': 'Check Cart', 'cart': i,
                       'timeoutMs': 300, 'offline': self.offline,
                       **({'prefetch': {'maxAgeS': self.prefetch}} if self.prefetch is not None else {})},
                      {'id': self.sid(c + '.decided'), 'type': 'signal', 'label': 'Decided', 'name': 'decided:%d' % i},
                      {'id': self.sid(c + '.if'), 'type': 'ifDecision', 'label': 'Fill Or Skip', 'cart': i,
                       'fill': self.fill(i), 'skip': self.skip(i)}]
        steps += [self.lift('ot2.end.lift1'), self.tube_top('ot2.end.tube')]
        if self.wax:
            steps.append({'id': self.sid('ot2.end.blowout'), 'type': 'blowOut', 'label': 'Blow Out', 'labware': 'tuberack',
                          'well': 'A3', 'flowRate': 7.56, 'draw': True})
        steps += [self.lift('ot2.end.lift2'), {'id': self.sid('ot2.end.drop'), 'type': 'dropTip', 'label': 'Drop Tip'}]
        if self.final_home:
            steps.append({'id': self.sid('ot2.end.home'), 'type': 'home', 'label': 'Home'})
        steps += [{'id': self.sid('ot2.end.done'), 'type': 'signal', 'label': 'Done', 'name': 'done'}]
        return steps

    def play(self, sid, kind, start, end, fires=False):
        return {'id': self.sid(sid), 'type': 'playArm', 'label': 'Play %s' % kind.title(),
                'animation': {'kind': 'move_set', 'id': 'ms-' + kind, 'name': kind.title()},
                'recording': 'sp-abcd1234-' + sid, 'jsonl': '{"t":0,"goals":%s}\n{"t":1,"goals":%s}\n' % (start, end),
                'frameCount': 2, 'durationS': 0.2, 'startPose': list(start), 'endPose': list(end),
                'arrivalTolerance': 150, 'hasFires': fires}

    def arm(self):
        steps = [{'id': self.sid('arm.wait.calibrated'), 'type': 'waitFor', 'label': 'Wait Calibrated', 'name': 'calibrated'},
                 self.play('arm.grab1', 'grab', P_HOME, P_STAGE),
                 {'id': self.sid('arm.onstage1'), 'type': 'signal', 'label': 'On Stage', 'name': 'onStage:1'}]
        for i in range(1, self.n + 1):
            a = 'arm.c%d' % i
            more = i < self.n
            fill = [{'id': self.sid(a + '.wait.filled'), 'type': 'waitFor', 'label': 'Wait Filled', 'name': 'filled:%d' % i}]
            if self.chain and more:
                fill.append(self.play(a + '.withdrawgrab', 'withdraw', P_STAGE, P_STAGE))
            else:
                fill.append(self.play(a + '.withdraw', 'withdraw', P_STAGE, P_HOME))
                if more:
                    fill.append(self.play(a + '.fill.grab', 'grab', P_HOME, P_STAGE))
            skip = [{'id': self.sid(a + '.wait.clear'), 'type': 'waitFor', 'label': 'Wait Clear', 'name': 'clear:%d' % i},
                    self.play(a + '.fail', 'fail', P_STAGE, P_HOME, fires=True)]
            if more:
                skip.append(self.play(a + '.skip.grab', 'grab', P_HOME, P_STAGE))
            steps += [{'id': self.sid(a + '.wait.decided'), 'type': 'waitFor', 'label': 'Wait Decided', 'name': 'decided:%d' % i},
                      {'id': self.sid(a + '.if'), 'type': 'ifDecision', 'label': 'Fill Or Skip', 'cart': i, 'fill': fill,
                       'skip': skip}]
            if more:
                steps.append({'id': self.sid(a + '.onstage'), 'type': 'signal', 'label': 'On Stage', 'name': 'onStage:%d' % (i + 1)})
        if self.extras:
            steps += [{'id': self.sid('arm.end.wait'), 'type': 'waitFor', 'label': 'Wait Done', 'name': 'done'},
                      {'id': self.sid('arm.end.fire'), 'type': 'fire', 'label': 'Fire Bottom', 'pin': 17, 'ms': 300},
                      {'id': self.sid('arm.end.conveyor'), 'type': 'conveyor', 'label': 'Conveyor', 'ms': 500},
                      {'id': self.sid('arm.end.note'), 'type': 'note', 'label': 'Note', 'text': 'Line Done'}]
        return steps

    def build(self):
        ot2 = self.ot2()
        arm = self.arm()
        safe = [{'id': 'safe.lift1', 'type': 'lift', 'label': 'Lift'},
                {'id': 'safe.tube', 'type': 'moveToWell', 'label': 'Tube Top', 'labware': 'tuberack', 'well': 'A3',
                 'origin': 'top', 'offset': {'x': 0, 'y': 0, 'z': 0}},
                {'id': 'safe.blowout', 'type': 'blowOut', 'label': 'Blow Out', 'labware': 'tuberack', 'well': 'A3',
                 'flowRate': 7.56, 'draw': self.wax},
                {'id': 'safe.lift2', 'type': 'lift', 'label': 'Lift'},
                {'id': 'safe.drop', 'type': 'dropTip', 'label': 'Drop Tip'},
                {'id': 'safe.home', 'type': 'home', 'label': 'Home'}]
        bottom = 0.0 + TUBE_OFFSET['z'] + 5.0
        return {
            'schema': SCHEMA,
            'meta': {'name': 'Test Line', 'kind': 'arm-wax-line', 'fluid': self.fluid, 'carts': self.n,
                     'compiledAt': '2026-12-04T12:00:00.000Z', 'compiledBy': 'test', 'compilerVersion': 'test', 'inputs': {}},
            'robot': {'id': 'robot-b14', 'name': 'B14', 'slot': 'b14'},
            'setup': {
                'pipette': {'name': 'p20_single_gen2', 'mount': 'right'},
                'labware': [
                    {'role': 'tiprack', 'slot': '11', 'loadName': 'cosmasanddamian_96_tiprack_20ul', 'definition': tiprack_def(),
                     'offset': {'x': 0, 'y': 0, 'z': 0}},
                    {'role': 'tuberack', 'slot': '10', 'loadName': 'cosmas_and_damian_drybath_tuberack',
                     'definition': tuberack_def(), 'offset': dict(TUBE_OFFSET)},
                ],
                'maxPerAspiration': 20, 'tipCapacity': 21, 'firstTipIndex': 0, 'tipIndexExact': False,
                'tiprackRefilled': False, 'tipsInRack': 96,
                'sourceVolume': 50 + self.n * self.batch,
                'tubeModel': {'well': 'A3', 'rimZ': bottom + 40.0, 'bottomZ': bottom, 'table': TABLE, 'coverMm': 2,
                              'maxDepthBelowRim': 50.25, 'minTipClearance': 1.5, 'deadVolume': 50},
            },
            'zones': [
                {'name': 'stage', 'min': {'x': 170, 'y': 110, 'z': 0}, 'max': {'x': 230, 'y': 170, 'z': 110}},
                {'name': 'calibrator', 'min': {'x': 110, 'y': 155, 'z': 0}, 'max': {'x': 145, 'y': 185, 'z': 100}},
                {'name': 'scan', 'min': {'x': 180, 'y': 120, 'z': 85}, 'max': {'x': 220, 'y': 160, 'z': 140}},
                {'name': 'tube', 'min': {'x': 0, 'y': 271.5, 'z': 0}, 'max': {'x': 128, 'y': 357, 'z': 100}},
                {'name': 'tiprack', 'min': {'x': 132.5, 'y': 271.5, 'z': 0}, 'max': {'x': 260, 'y': 357, 'z': 100}},
            ],
            'liftedZ': 150.0,
            **({'safeTravelMinY': self.safe_min_y} if self.lift_mode == 'safeHeight' and self.safe_min_y is not None else {}),
            'bounds': {'min': {'x': 0, 'y': 0, 'z': 0}, 'max': {'x': 400, 'y': 400, 'z': 250}},
            'tracks': {'ot2': ot2, 'arm': arm},
            'safeStop': safe,
            'runner': {'lookahead': self.lookahead, 'armPiUrl': 'http://169.254.42.1:8000', 'armLinkLostMs': 3000},
        }


def build(**kw):
    return Builder(**kw).build()


def assignment_for(program, run_id='run-1', refilled=False, control_seq=0, snapshot=None):
    text = json.dumps(program)
    out = {'runId': run_id, 'programJson': text, 'stamp': hashlib.sha256(text.encode('utf-8')).hexdigest(),
           'tiprackRefilled': refilled, 'controlSeq': control_seq}
    if snapshot is not None:
        out['cartSnapshot'] = snapshot
    return out


def snapshot(eligible=(), records_carts=True, test_mode=False):
    """A Cart Check Pre-fetched snapshot as BIMS hands it out (spec §14.22)."""
    return {'schema': 'bims.cart-snapshot/1', 'takenAt': '2026-12-04T12:00:00.000Z', 'recordsCarts': records_carts,
            'testMode': test_mode, 'eligible': sorted(eligible), 'complete': True}


def end_poses(program):
    out = {}
    import program as prog_mod
    for s in prog_mod.all_steps(program):
        if s['type'] == 'playArm':
            out[s['recording']] = s['endPose']
    return out
