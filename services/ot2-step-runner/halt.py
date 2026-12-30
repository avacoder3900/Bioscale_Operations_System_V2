"""The OT-2's motion halt line, pulled by an operator Stop (0.6.1).

The OT-2's Raspberry Pi drives the Smoothie motor board's HALT input from GPIO 18
(active low). The robot-server pulls it on a protocol run's Stop; the board then
answers "ALARM: Kill button pressed" and every axis stops within about half a second.
A maintenance run (what the Step Program runner drives) has no stop action at all:
robot-server 8.7.0 lets the command in progress run to its end (B07 test 2026-12-09).

The robot-server owns the line through the GPIO character device, so it cannot be
requested a second time. This module writes the pin through the Pi's GPIO registers
(/dev/gpiomem), the same signal on the same wire, without touching any Opentrons
software (Alejandro 2026-12-09: never modify the OT-2's software).

    line = HaltLine()            # GPIO 18, /dev/gpiomem
    line.check()                 # None when it can pulse, else why not
    line.pulse()                 # low for 0.25 s, then high again; returns ms

Python 3.7+, standard library only.
"""
import mmap
import os
import struct
import time

GPIOMEM = '/dev/gpiomem'
HALT_PIN = 18
PULSE_S = 0.25

# BCM283x GPIO register offsets (bytes).
GPFSEL0 = 0x00
GPSET0 = 0x1C
GPCLR0 = 0x28
GPLEV0 = 0x34


class HaltError(RuntimeError):
    pass


class HaltLine(object):
    def __init__(self, pin=HALT_PIN, path=GPIOMEM, pulse_s=PULSE_S, sleep=time.sleep, opener=None):
        if not (0 <= int(pin) <= 31):
            raise ValueError('halt pin must be GPIO 0-31')
        self.pin = int(pin)
        self.path = path
        self.pulse_s = float(pulse_s)
        self._sleep = sleep
        self._opener = opener or self._open

    def _open(self):
        fd = os.open(self.path, os.O_RDWR | os.O_SYNC)
        try:
            return mmap.mmap(fd, 4096, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
        finally:
            os.close(fd)

    @staticmethod
    def _rd(m, off):
        return struct.unpack_from('<I', m, off)[0]

    @staticmethod
    def _wr(m, off, val):
        struct.pack_into('<I', m, off, val)

    def _why_not(self, m):
        fsel = (self._rd(m, GPFSEL0 + 4 * (self.pin // 10)) >> (3 * (self.pin % 10))) & 0x7
        if fsel != 1:
            return 'GPIO %d Is Not An Output (Function %d)' % (self.pin, fsel)
        if not (self._rd(m, GPLEV0) >> self.pin) & 1:
            return 'GPIO %d Already Low' % self.pin
        return None

    def check(self):
        """None when the line is the robot-server's output, high (running); else why not."""
        try:
            m = self._opener()
        except Exception as e:
            return 'Halt Line Unavailable: %s' % e
        try:
            return self._why_not(m)
        finally:
            m.close()

    def pulse(self):
        """Pull the line low for pulse_s, then high again. Returns the time it was low (ms).
        Raises HaltError when the line is not in its normal state (nothing is written then)."""
        try:
            m = self._opener()
        except Exception as e:
            raise HaltError('Halt Line Unavailable: %s' % e)
        try:
            why = self._why_not(m)
            if why:
                raise HaltError(why)
            bit = 1 << self.pin
            t0 = time.monotonic()
            self._wr(m, GPCLR0, bit)
            try:
                self._sleep(self.pulse_s)
            finally:
                self._wr(m, GPSET0, bit)
            return round((time.monotonic() - t0) * 1000.0)
        finally:
            m.close()


def from_config(cfg):
    """The halt line unless HALT_ON_STOP is 0 / off / false, or the Pi has no /dev/gpiomem."""
    flag = str(cfg.get('HALT_ON_STOP', '1')).strip().lower()
    if flag in ('0', 'off', 'false', 'no'):
        return None
    path = cfg.get('HALT_GPIOMEM') or GPIOMEM
    if not os.path.exists(path):
        return None
    return HaltLine(pin=int(cfg.get('HALT_GPIO') or HALT_PIN), path=path)
