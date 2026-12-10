"""The tip tracker file, shared with protocols/Wax_Filling_GEN7_ArmStage.py
(spec §7.5): /data/tip_tracker_<hostname>.json = {next_tip_index, hostname},
read and written with the .py's exact semantics, so the protocol mode never
reuses a tip the step mode took and the other way round.

0.7.0: kind 'reagent' is Reagent_Filling_GEN7_ArmStage.py's own file,
/data/tip_tracker_reagent_<hostname>.json (its 200 uL rack), never the wax one.
"""
import json
import os
import socket


class TipTracker(object):
    def __init__(self, total, data_dir='/data', hostname=None, log=None, kind=None):
        self.total = int(total)
        self.hostname = hostname or socket.gethostname()
        name = ('tip_tracker_%s_%s.json' % (kind, self.hostname)) if kind else ('tip_tracker_%s.json' % self.hostname)
        self.path = os.path.join(data_dir, name)
        self._log = log or (lambda msg: None)
        self.index = 0

    def load(self):
        """load_tip_state(): missing file / out of range / unreadable -> 0."""
        try:
            with open(self.path, 'r') as f:
                data = json.load(f)
            idx = int(data.get('next_tip_index', 0))
            if idx < 0 or idx >= self.total:
                self._log('TIP TRACKER: index %d out of range - resetting to 0' % idx)
                return 0
            return idx
        except (IOError, OSError) as e:
            if isinstance(e, FileNotFoundError):
                self._log('TIP TRACKER: no state file found - starting from A1')
            else:
                self._log('TIP TRACKER: error reading state (%s) - resetting to 0' % e)
            return 0
        except Exception as e:
            self._log('TIP TRACKER: error reading state (%s) - resetting to 0' % e)
            return 0

    def save(self, index):
        """save_tip_state(): never raises."""
        try:
            with open(self.path, 'w') as f:
                json.dump({'next_tip_index': index, 'hostname': self.hostname}, f)
        except Exception as e:
            self._log('TIP TRACKER: warning - could not save state: %s' % e)

    def start(self, refilled, first_tip_index, exact):
        """The starting index (spec §7.5, the .py's start-up block):
        refilled -> 0 and reset the file; exact -> firstTipIndex; else the
        further of the tracker and firstTipIndex. Saved whenever it moved."""
        if refilled:
            self.index = 0
            self.save(0)
            self._log('TIP TRACKER: tiprack marked as refilled - reset to A1')
            return self.index
        self.index = self.load()
        bims = int(first_tip_index) if first_tip_index is not None else -1
        if 0 <= bims < self.total and exact:
            self._log('TIP TRACKER: next tip set by hand in BIMS - index %d (the tracker said %d)' % (bims, self.index))
            self.index = bims
            self.save(self.index)
        elif 0 <= bims < self.total and bims > self.index:
            self._log('TIP TRACKER: BIMS counts tips through index %d as used - skipping from index %d' % (bims - 1, self.index))
            self.index = bims
            self.save(self.index)
        return self.index

    def exhausted(self):
        return self.index >= self.total

    def reset_after_refill(self):
        """After the 'Tiprack Empty' pause: continue from A1."""
        self.index = 0
        self.save(0)

    def consume(self):
        """One pick-up done: advance and save. Returns the index that was used."""
        used = self.index
        self.index += 1
        self.save(self.index)
        return used
