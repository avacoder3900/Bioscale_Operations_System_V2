# Sonic Analysis Algorithm: Tuning Notes

Last updated 2026-12-18.

The Sonic Analysis Algorithm listens to an SPU recording and confirms each step of the SONIC test from the sound of the motion.
The code is `src/lib/server/sonic/motion.ts`.
Each recording page shows the result as "N Of 79 Steps Confirmed".

## Future Data Is Needed Before Any More Tuning

The current settings were tuned on only 9 recordings.

That is enough to see the patterns below, but not enough to rule out tuning to those 9.

Do not change the settings again until more recordings exist.

Collect at least 5 new single-SPU recordings, made with the microphone as close to the SPU as possible.

Then check their confirmed-step counts before changing anything.

A change must be tested on every kept recording, old and new, and must not lose a step on any of them.

## Recordings It Was Tuned On

All 9 are iMM-6C, lossless, made 2026-12-09 to 2026-12-10, and hand-picked as the best of that run.

| Recording | Steps Confirmed |
|---|---|
| 0212_r5 | 79 Of 79 |
| 0214_r5 | 79 Of 79 |
| 0215_r2 | 79 Of 79 |
| 0217_r4 | 79 Of 79 |
| 0226_r6 | 79 Of 79 |
| 0237_r6 | 78 Of 79 |
| 0246_r5 | 79 Of 79 |
| 0249_r8 | 79 Of 79 |
| 0255_r7 | 77 Of 79 |

The 29 older October .m4a recordings were not used for tuning.

They still carry the earlier analysis until someone re-analyzes them.

## What Caused Missing Steps

All three causes come from the motor's hold hum, the sound it makes while standing still.

### Hum Joins Repeat Moves Together

The hum fills the pause between two 0.24 s repeat moves, so they come out as one sound.

Fix: a sound under 6 s is split wherever it drops 4 dB below its own loud part for 0.3 s or more.

Long step groups, such as the 23 s Steps 30–33, are never split, because they have quiet parts of their own.

### Hum Makes A Move Start Early

In every other pause the hum climbs to the detection level just before the next move.

The move then seemed to start up to 0.6 s early, and the matcher rejected it for being too long.

Fix: a sound of 1 s or less is trimmed where it sits 5 dB below its own loud part.

Longer sounds, such as Steps 2–5, are not trimmed, because their quiet parts are real motion.

### Oscillations Run Long

Steps 27–28 and 43–44 (an oscillation followed by a wait) ran 1.3 s and 2.3 s past the model on every SPU.

Fix: the expected length of an oscillation followed by a wait includes 1.3 s of settling.

## What It Cannot Find

These misses are not detection errors, so no setting will fix them.

- **0255_r7, Step 35 · 11 and · 12:** the recording has 4 s of plain hum where these moves should be, with no move sound in it.
- **0246_r5, Step 25 · 12:** the move is only about 6 dB above the room, right at the detection limit.
- **0237_r6:** one similarly faint move. It is confirmed in one copy of the recording and missed in another.

Making the algorithm more sensitive to catch these would start counting the hum itself as moves.

## The Main Limit

The algorithm depends on the moves being louder than the hum.

That gap belongs to the SPU, not the microphone placement, because a closer microphone makes both louder.

On 0255_r7 the moves are only 5–6 dB above the hum, and that is where it struggles.

An SPU whose hum is as loud as its moves will show missing steps.

## Current Settings

All are constants at the top of `motion.ts`.

| Setting | Value | What It Does |
|---|---|---|
| `DIP_DB` | 4 dB | How far a pause must drop to split two moves |
| `DIP_MIN_S` | 0.3 s | How long that drop must last |
| `DIP_MAX_RUN_S` | 6 s | Longest sound that may be split |
| `TRIM_DB` | 5 dB | How far below a move its lead-in or tail is trimmed |
| `TRIM_MAX_RUN_S` | 1 s | Longest sound that may be trimmed |
| `OSC_END_SETTLE_S` | 1.3 s | Settling added after an oscillation followed by a wait |

`DIP_DB` gave the same results on all 9 recordings anywhere from 3 dB to 4 dB, so it is not on a knife edge.

## How To Investigate A Missing Step

1. Find the expected time of the missing step from its confirmed neighbours.
2. Print the motion loudness every 40 ms around that time (`motionFeatures` in `motion.ts`).
3. If a move sound is there, the algorithm misread it: compare its start, end, and loudness with the hum around it.
4. If there is only hum, the move made no sound in that recording, and it is not an algorithm problem.

To re-analyze chosen recordings in BIMS with the current code:

```
npx tsx --tsconfig scripts/tsconfig.json scripts/sonic-reanalyze.ts --env .env --ids <id>,<id>
```
