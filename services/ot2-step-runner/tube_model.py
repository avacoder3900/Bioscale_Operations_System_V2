"""The wax tube's height model, ported verbatim from
protocols/Wax_Filling_GEN7_ArmStage.py (spec §6.3): source_height,
tube_depth_for and park's fallback. src/lib/step-program/tube-model.ts is the
TypeScript twin; the numbers must agree.

The model is the program's setup.tubeModel:
  rimZ / bottomZ     the A3 tube's top()/bottom() z, deck frame (rack offset in)
  table              [[uL, mm above the bottom], ...] keys ascending
  coverMm            aspirate_cover (2)
  maxDepthBelowRim   max_aspirate_depth (50 + .25)
  minTipClearance    the run's min_tip_clearance
  lookup             0.7.0: 'clamped' = the reagent .py's liquid_height and
                     aspirate_depth_below_rim (Reagent_Filling_GEN7_ArmStage.py):
                     rimZ / bottomZ are its fixed TUBE_RIM_HEIGHT / TUBE_BOTTOM_HEIGHT
"""
import bisect


class TubeModelError(RuntimeError):
    pass


def source_height(model, source_volume):
    """Deck z of the liquid surface for source_volume uL: the .py's lookup with
    its bisect_left indexing kept exactly (the lower row is the first key >=
    the volume, interpolated toward the next key). A volume at or past the last
    key has no next row: the .py raises there, and so does this."""
    keys = [float(r[0]) for r in model['table']]
    heights = [float(r[1]) for r in model['table']]
    i = bisect.bisect_left(keys, source_volume)
    if i + 1 >= len(keys):
        raise TubeModelError('Wax Tube Model Out Of Range (%s uL)' % source_volume)
    ratio = (source_volume - keys[i]) / (keys[i + 1] - keys[i])
    correction = (heights[i + 1] - heights[i]) * ratio
    return float(model['bottomZ']) + heights[i] + correction


def tube_depth_for(model, source_volume, aspirate_volume):
    """How far below the rim the tip end sits to aspirate aspirate_volume with
    source_volume in the tube; clamped to the floor + min_tip_clearance. None
    when the model says it is too deep (the .py's None)."""
    rim = float(model['rimZ'])
    aspirate_end = rim - source_height(model, source_volume - aspirate_volume)
    cover = float(model['coverMm'])
    if (aspirate_end + cover) > float(model['maxDepthBelowRim']):
        return None
    tip_floor_z = float(model['bottomZ']) + float(model['minTipClearance'])
    target_below_rim = aspirate_end + cover
    target_tip_z = rim - target_below_rim
    if target_tip_z < tip_floor_z:
        target_below_rim = rim - tip_floor_z
    return target_below_rim


def clamped(model, source_volume, aspirate_volume):
    """True when tube_depth_for clamped to the floor (the .py comments it)."""
    rim = float(model['rimZ'])
    d = tube_depth_for(model, source_volume, aspirate_volume)
    return d is not None and abs(d - (rim - (float(model['bottomZ']) + float(model['minTipClearance'])))) < 1e-12


def is_clamped(model):
    return model.get('lookup') == 'clamped'


def liquid_height(table, volume):
    """The reagent .py's liquid_height: the table interpolated, clamped to its
    ends (same operations in the same order, so the same doubles)."""
    vols = [float(r[0]) for r in table]
    hs = [float(r[1]) for r in table]
    if volume <= vols[0]:
        return hs[0]
    if volume >= vols[-1]:
        return hs[-1]
    i = bisect.bisect_left(vols, volume)
    f = (volume - vols[i - 1]) / (vols[i] - vols[i - 1])
    return hs[i - 1] + (hs[i] - hs[i - 1]) * f


def clamped_depth(model, source_volume, aspirate_volume):
    """The reagent .py's aspirate_depth_below_rim: cover under the liquid left
    after the aspirate, never closer than min_tip_clearance to the bottom."""
    bottom = float(model['bottomZ'])
    target = bottom + liquid_height(model['table'], source_volume - aspirate_volume) - float(model['coverMm'])
    floor = bottom + float(model['minTipClearance'])
    return float(model['rimZ']) - max(target, floor)


def aspirate_depth(model, source_volume, aspirate_volume):
    """aspirate_batch: below_rim, or the .py's refusal when the tube is too low."""
    if is_clamped(model):
        return clamped_depth(model, source_volume, aspirate_volume)
    d = tube_depth_for(model, source_volume, aspirate_volume)
    if d is None:
        raise TubeModelError('Wax Tube Too Low')
    return d


def park_depth(model, source_volume, holding_volume, remainder):
    """park(): the aspirate height for what the tip holds (at least the
    remainder), falling back to the floor + min_tip_clearance."""
    if is_clamped(model):
        return clamped_depth(model, source_volume, max(holding_volume, remainder))
    d = tube_depth_for(model, source_volume, max(holding_volume, remainder))
    if d is None:
        d = float(model['rimZ']) - (float(model['bottomZ']) + float(model['minTipClearance']))
    return d
