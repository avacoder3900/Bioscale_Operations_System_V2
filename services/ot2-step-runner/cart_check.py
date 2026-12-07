"""Cart Check 'Pre-fetched' (spec §14.22): decide fill or skip on the Pi from
the cart snapshot BIMS hands out with the assignment, or say why BIMS must be
asked live. A hand mirror of src/lib/step-program/cart-check.ts
decidePrefetched; both are held to
src/lib/step-program/__vectors__/cart-check/prefetch.json."""

import hashlib

SNAPSHOT_SCHEMA = 'bims.cart-snapshot/1'


def list_hash(eligible):
    """sha1 of the sorted barcodes joined by newlines: BIMS's cartListHash (runner.ts).
    The heartbeat sends it so BIMS answers with a new list only when the Pi's is out of date."""
    return hashlib.sha1('\n'.join(sorted(eligible)).encode('utf-8')).hexdigest()
NO_BARCODE_REASON = 'No Barcode Read'


def repeat_reason(barcode):
    """cartScanProblem's text for a cart already put on this run, verbatim."""
    return u'Cartridge %s is at "wax_filling" — only backed carts (status backing) can be wax filled.' % barcode


def is_snapshot(s):
    return (isinstance(s, dict) and s.get('schema') == SNAPSHOT_SCHEMA and isinstance(s.get('takenAt'), str)
            and isinstance(s.get('recordsCarts'), bool) and isinstance(s.get('testMode'), bool)
            and isinstance(s.get('complete'), bool) and isinstance(s.get('eligible'), list)
            and all(isinstance(b, str) for b in s['eligible']))


def decide(snapshot, barcode, age_s, max_age_s, filled_this_run, eligible_set=None):
    """{'decision', 'reason', 'rule'} or {'fallback': 'no-snapshot'|'stale'|'unknown-barcode'}.
    eligible_set: a set of snapshot['eligible'] the caller built once (optional)."""
    barcode = (barcode if isinstance(barcode, str) else '').strip()[:200]
    if not barcode:
        return {'decision': 'skip', 'reason': NO_BARCODE_REASON, 'rule': 'no-barcode'}
    if not is_snapshot(snapshot):
        return {'fallback': 'no-snapshot'}
    if not snapshot['recordsCarts']:
        return {'decision': 'fill', 'reason': None, 'rule': 'presence-only'}
    if barcode in filled_this_run:
        return {'decision': 'skip', 'reason': repeat_reason(barcode), 'rule': 'repeat'}
    try:
        fresh = age_s is not None and 0 <= float(age_s) <= float(max_age_s)
    except (TypeError, ValueError):
        fresh = False
    if not fresh:
        return {'fallback': 'stale'}
    eligible = eligible_set if eligible_set is not None else snapshot['eligible']
    if barcode in eligible:
        return {'decision': 'fill', 'reason': None, 'rule': 'eligible'}
    return {'fallback': 'unknown-barcode'}
