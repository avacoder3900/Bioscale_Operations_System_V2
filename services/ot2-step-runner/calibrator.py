"""The tip calibrator on USB serial: finding it and the baseline 'C' read,
verbatim from protocols/Wax_Filling_GEN7_ArmStage.py (_probe_for_calibrator,
_find_calibrator, serial_*_with_retry, the offset baseline read).

pyserial is imported lazily (the OT-2 image ships it; the tests inject a fake).
"""
import glob
import json
import os
import re
import socket
import time

BAUD = 115200
_BASELINE_RE = re.compile(rb'(-?\d+(?:\.\d+)?)\s*:\s*(-?\d+(?:\.\d+)?)')


def _serial_module():
    import serial  # noqa: lazy on purpose
    return serial


def _serial_exception():
    try:
        return _serial_module().SerialException
    except Exception:
        return Exception


def serial_read_with_retry(ser, max_retries=3, timeout=0.5, sleep=time.sleep):
    exc = _serial_exception()
    for attempt in range(max_retries):
        try:
            original_timeout = ser.timeout
            ser.timeout = timeout
            data = ser.readline()
            ser.timeout = original_timeout
            if data:
                return data
        except exc:
            if attempt == max_retries - 1:
                raise
            sleep(0.1)
    raise IOError('Failed to read from serial port after %d attempts' % max_retries)


def serial_write_with_retry(ser, data, max_retries=3, sleep=time.sleep):
    exc = _serial_exception()
    for attempt in range(max_retries):
        try:
            ser.write(data)
            ser.flush()
            return
        except exc:
            if attempt == max_retries - 1:
                raise
            sleep(0.1)


def parse_baseline(raw):
    m = _BASELINE_RE.search(raw or b'')
    if not m:
        raise ValueError('Invalid offset data format: %r' % (raw,))
    return float(m.group(1)), float(m.group(2))


class Calibrator(object):
    """Finds the calibrator among /dev/ttyACM*, remembering its port in
    /data/calibrator_port_<hostname>.json (an ordering hint only, as in the .py).
    The gantry scanner is never opened: neither /dev/scanner nor the
    SCANNER_SERIAL_PORT of the bridge's .env (as the bridge's own
    _open_calibrator_serial skips it)."""

    def __init__(self, data_dir='/data', hostname=None, open_serial=None, list_ports=None,
                 scanner_link='/dev/scanner', sleep=None, clock=None, log=None, bridge_env=None):
        self.data_dir = data_dir
        self.hostname = hostname or socket.gethostname()
        self._open = open_serial or self._open_real
        self._list = list_ports or (lambda: sorted(glob.glob('/dev/ttyACM*')))
        self.scanner_link = scanner_link
        self.bridge_env = bridge_env
        self._sleep = sleep or time.sleep
        self._clock = clock or time.time
        self._log = log or (lambda msg: None)
        self.ser = None

    @staticmethod
    def _open_real(port):
        return _serial_module().Serial(port=port, baudrate=BAUD, timeout=0.5)

    @property
    def cache_path(self):
        return os.path.join(self.data_dir, 'calibrator_port_%s.json' % self.hostname)

    def remembered_port(self):
        try:
            with open(self.cache_path, 'r') as f:
                p = json.load(f).get('port')
            return p if isinstance(p, str) and p.startswith('/dev/tty') else None
        except Exception:
            return None

    def remember_port(self, port):
        try:
            with open(self.cache_path, 'w') as f:
                json.dump({'port': port, 'savedAt': time.time()}, f)
        except Exception as e:
            self._log('Calibrator port cache: could not save (%s)' % e)

    def _scanner_ports(self):
        """Real paths of every port the gantry scanner may be on."""
        out = set()
        try:
            if self.scanner_link and os.path.islink(self.scanner_link):
                out.add(os.path.realpath(self.scanner_link))
        except Exception:
            pass
        if self.bridge_env:
            from scanner import read_env_file
            port = (read_env_file(self.bridge_env).get('SCANNER_SERIAL_PORT') or '').strip()
            if port:
                try:
                    out.add(os.path.realpath(port))
                except Exception:
                    pass
        return out

    def probe_ports(self):
        scanners = self._scanner_ports()
        ports = []
        for port in self._list():
            try:
                real = os.path.realpath(port)
            except Exception:
                real = port
            if port in scanners or real in scanners:
                continue
            ports.append(port)
        remembered = self.remembered_port()
        if remembered in ports:
            ports.remove(remembered)
            ports.insert(0, remembered)
        for port in ports:
            s = None
            try:
                s = self._open(port)
                self._sleep(0.3)
                s.reset_input_buffer()
                s.write(b'C')
                s.flush()
                reply = s.readline()
                if reply and b':' in reply:
                    self._log('Calibrator found on %s: %r' % (port, reply))
                    if port != remembered:
                        self.remember_port(port)
                    return s
                s.close()
            except Exception as e:
                self._log('Calibrator probe on %s failed: %s' % (port, e))
                try:
                    if s:
                        s.close()
                except Exception:
                    pass
        return None

    def find(self, wait_s=25):
        deadline = self._clock() + wait_s
        while True:
            s = self.probe_ports()
            if s:
                self.ser = s
                return s
            if self._clock() >= deadline:
                return None
            self._sleep(1.5)

    def is_open(self):
        return self.ser is not None and bool(getattr(self.ser, 'is_open', True))

    def baseline(self):
        """The 'C' read: (x, y). Raises when it cannot be read or parsed."""
        serial_write_with_retry(self.ser, b'C', sleep=self._sleep)
        raw = serial_read_with_retry(self.ser, sleep=self._sleep)
        return parse_baseline(raw)

    def close(self):
        try:
            if self.ser is not None and getattr(self.ser, 'is_open', True):
                self.ser.close()
        except Exception:
            pass
        self.ser = None
