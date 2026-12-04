"""Decode the STS3215 position sign bit in the Pi's FeetechBus (2026-12-04).

The servo reports Present_Position / Goal_Position as sign-magnitude: bit 15
is the minus sign, bits 0-14 the size. ``src/hardware/_feetech_bus.py`` masked
every position read with ``& 0x0FFF``, which dropped the sign: the wrist roll
turned clockwise past 0 read −788 as 788, so the numbers seemed to repeat
(sampled side by side against GET /servos/state, which already decodes it).
Its own comment's "0x8321 -> 801" was really −801.

This patch:
  * read: position registers decode sign-magnitude (−788 stays −788);
  * write: a negative position goal is encoded the same way (before, a
    negative int went out as two's complement bytes, a wild value).

The servo's own angle limits (EEPROM 9/11) still bound every goal it drives
to; nothing here changes them.

Run on the Pi from ~/robot-arm:  python3 scripts/install_position_sign_fix.py
then restart the service while GET /sessions/active is {"active": null}.
Idempotent; keeps src/hardware/_feetech_bus.py.bak-pre-sign.
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

TARGET = Path(__file__).resolve().parents[1] / "src" / "hardware" / "_feetech_bus.py"
MARK = "_from_sign_magnitude"

OLD_READ = """                if name in _POSITION_REGS:
                    # The STS3215 encoder is 12-bit (0..4095), but these
                    # servos return the raw 16-bit word with high bits set
                    # (0x8321 -> 801 observed on this arm). Unmasked, that
                    # value poisons goal arithmetic and range clamping.
                    value &= 0x0FFF
"""
NEW_READ = """                if name in _POSITION_REGS:
                    # Sign-magnitude (2026-12-04): bit 15 is the minus sign.
                    # The old `& 0x0FFF` dropped it, so a joint turned past 0
                    # read -788 as 788 (and 0x8321 as 801; it was -801).
                    value = _from_sign_magnitude(value)
"""

OLD_WRITE = """        reg = REGISTERS[name]
        if reg.length == 1:
            comm, _ = self._packet_handler.write1ByteTxRx("""
NEW_WRITE = """        reg = REGISTERS[name]
        if name in _POSITION_REGS:
            value = _to_sign_magnitude(value)
        if reg.length == 1:
            comm, _ = self._packet_handler.write1ByteTxRx("""

OLD_COMMENT = "# Registers holding a 12-bit encoder position that must be masked on read.\n"
NEW_COMMENT = "# Position registers: sign-magnitude words, decoded on read and encoded on write.\n"

OLD_CLASS = """class FeetechBus:"""
NEW_CLASS = '''def _from_sign_magnitude(raw: int) -> int:
    """STS3215 position word -> signed steps (bit 15 = minus)."""
    magnitude = raw & 0x7FFF
    return -magnitude if raw & 0x8000 else magnitude


def _to_sign_magnitude(value: int) -> int:
    """Signed steps -> STS3215 position word (bit 15 = minus)."""
    value = int(value)
    return 0x8000 | min(-value, 0x7FFF) if value < 0 else min(value, 0x7FFF)


class FeetechBus:'''


def main() -> int:
    src = TARGET.read_text(encoding="utf-8")
    if MARK in src:
        print("already installed")
        return 0
    for old in (OLD_READ, OLD_WRITE, OLD_CLASS, OLD_COMMENT):
        if src.count(old) != 1:
            print(f"pattern not found exactly once, nothing changed:\n{old}", file=sys.stderr)
            return 1
    backup = TARGET.with_name(TARGET.name + ".bak-pre-sign")
    if not backup.exists():
        shutil.copy2(TARGET, backup)
    src = src.replace(OLD_READ, NEW_READ).replace(OLD_WRITE, NEW_WRITE).replace(OLD_CLASS, NEW_CLASS).replace(OLD_COMMENT, NEW_COMMENT)
    TARGET.write_text(src, encoding="utf-8")
    print(f"patched {TARGET} (backup {backup.name})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
