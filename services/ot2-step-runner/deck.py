"""OT-2 deck geometry the runner needs without asking the robot: slot origins
(ot2_standard deck), where a labware well's top/bottom lands (definition +
slot + run labware offset, as Well.top()/bottom() resolve), the tip rack's
well order, and which program zone a point is in."""

# ot2_standard deck definition, slot lower-left corners (mm).
SLOT_ORIGINS = {
    '1': (0.0, 0.0, 0.0), '2': (132.5, 0.0, 0.0), '3': (265.0, 0.0, 0.0),
    '4': (0.0, 90.5, 0.0), '5': (132.5, 90.5, 0.0), '6': (265.0, 90.5, 0.0),
    '7': (0.0, 181.0, 0.0), '8': (132.5, 181.0, 0.0), '9': (265.0, 181.0, 0.0),
    '10': (0.0, 271.5, 0.0), '11': (132.5, 271.5, 0.0), '12': (265.0, 271.5, 0.0),
}


def definition_uri(definition):
    p = definition.get('parameters') or {}
    return '%s/%s/%s' % (definition.get('namespace'), p.get('loadName'), definition.get('version'))


def well_names(definition):
    """Wells in the definition's ordering (column by column: A1, B1, ... H1, A2 ...)."""
    out = []
    for col in definition.get('ordering') or []:
        out.extend(col)
    if not out:
        out = list((definition.get('wells') or {}).keys())
    return out


def well_point(labware, well, origin='top', offset=None):
    """Deck point of a well location of a program labware (setup.labware entry)."""
    d = labware['definition']
    w = (d.get('wells') or {}).get(well)
    if w is None:
        raise KeyError('%s has no well %s' % (labware.get('loadName'), well))
    sx, sy, sz = SLOT_ORIGINS[str(labware['slot'])]
    c = d.get('cornerOffsetFromSlot') or {'x': 0, 'y': 0, 'z': 0}
    o = labware.get('offset') or {'x': 0, 'y': 0, 'z': 0}
    x = sx + float(c.get('x', 0)) + float(o['x']) + float(w['x'])
    y = sy + float(c.get('y', 0)) + float(o['y']) + float(w['y'])
    z = sz + float(c.get('z', 0)) + float(o['z']) + float(w['z'])
    if origin == 'top':
        z += float(w.get('depth', 0))
    elif origin == 'center':
        z += float(w.get('depth', 0)) / 2.0
    off = offset or {'x': 0, 'y': 0, 'z': 0}
    return {'x': x + float(off['x']), 'y': y + float(off['y']), 'z': z + float(off['z'])}


def zone_of(zones, point):
    """Every zone name whose box holds the point (the checker's rule: inclusive)."""
    if point is None:
        return []
    out = []
    for zb in zones:
        lo, hi = zb['min'], zb['max']
        if all(float(lo[a]) <= float(point[a]) <= float(hi[a]) for a in ('x', 'y', 'z')):
            out.append(zb['name'])
    return out


# The zones no arm play may share with a low OT-2 (spec §7.6 / §11 collision; scan since §14.10).
GUARDED_ZONES = ('stage', 'calibrator', 'scan')


def in_arm_zone(zones, lifted_z, point):
    """True when the point is in the stage, the calibrator or the scan zone
    below liftedZ: the place no arm play may share with the OT-2."""
    if point is None:
        return False
    if float(point['z']) >= float(lifted_z):
        return False
    names = zone_of(zones, point)
    return any(n in names for n in GUARDED_ZONES)
