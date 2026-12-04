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


def aspirate_depth(model, source_volume, aspirate_volume):
    """aspirate_batch: below_rim, or the .py's refusal when the tube is too low."""
    d = tube_depth_for(model, source_volume, aspirate_volume)
    if d is None:
        raise TubeModelError('Wax Tube Too Low')
    return d


def park_depth(model, source_volume, holding_volume, remainder):
    """park(): the aspirate height for what the tip holds (at least the
    remainder), falling back to the floor + min_tip_clearance."""
    d = tube_depth_for(model, source_volume, max(holding_volume, remainder))
    if d is None:
        d = float(model['rimZ']) - (float(model['bottomZ']) + float(model['minTipClearance']))
    return d
