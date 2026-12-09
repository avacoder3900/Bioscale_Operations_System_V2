#!/usr/bin/env python3
"""Metrology tool laser agent (runs on the Raspberry Pi).

Reads the Panasonic HG-C laser's 4-20 mA output, averages a burst of samples, and posts the
result to BIMS, which pairs it with the stage position. BIMS answers with how soon to post
again (fast while a test page is open, slow otherwise) and how many samples to average, so
nothing here needs editing between tests. The mA -> mm conversion lives in BIMS.

    export BIMS_URL=https://<bims host>          # production BIMS, never a preview alias
    export STATION_AGENT_KEY=<fleet station key>
    export METROLOGY_TOOL_ID=<tool _id from /equipment/metrology>
    python3 metrology-laser-agent.py --source megaind        # Sequent Industrial Automation HAT
    python3 metrology-laser-agent.py --source ads1115        # ADS1115 across a 150 ohm shunt
    python3 metrology-laser-agent.py --source sim            # no hardware: a slow fake wave
    python3 metrology-laser-agent.py --source megaind --print   # bench check, posts nothing

megaind:  pip install SMmegaind                  (laser gray -> IN1+, shield -> IN1-)
ads1115:  pip install adafruit-circuitpython-ads1x15   (A0 across the shunt, gain 1)
"""
import argparse
import json
import math
import os
import statistics
import sys
import time
import urllib.error
import urllib.request


def make_reader(args):
    """Returns a function that gives one loop-current sample in mA."""
    if args.source == "megaind":
        import megaind  # type: ignore

        return lambda: float(megaind.get4_20In(args.stack, args.channel))
    if args.source == "ads1115":
        import board  # type: ignore
        import busio  # type: ignore
        import adafruit_ads1x15.ads1115 as ADS  # type: ignore
        from adafruit_ads1x15.analog_in import AnalogIn  # type: ignore

        ads = ADS.ADS1115(busio.I2C(board.SCL, board.SDA), address=args.address, gain=1)
        ads.data_rate = 128
        chan = AnalogIn(ads, getattr(ADS, f"P{args.channel - 1}"))
        return lambda: chan.voltage / args.shunt * 1000.0
    t0 = time.time()
    import random

    return lambda: 12.0 + 3.0 * math.sin((time.time() - t0) / 7.0) + random.gauss(0, 0.004)


def burst(read, n):
    samples = [read() for _ in range(max(1, n))]
    mean = statistics.fmean(samples)
    sd = statistics.stdev(samples) if len(samples) > 1 else 0.0
    return mean, sd, len(samples)


def post(url, key, body):
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "x-station-agent-key": key},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode())


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source", choices=["megaind", "ads1115", "sim"], required=True)
    ap.add_argument("--channel", type=int, default=1, help="HAT 4-20 mA input (1-4) or ADS1115 input (1-4)")
    ap.add_argument("--stack", type=int, default=0, help="megaind stack level")
    ap.add_argument("--address", type=lambda v: int(v, 0), default=0x48, help="ADS1115 I2C address")
    ap.add_argument("--shunt", type=float, default=150.0, help="ADS1115 shunt resistor, ohms")
    ap.add_argument("--samples", type=int, default=20, help="samples per reading until BIMS says otherwise")
    ap.add_argument("--print", action="store_true", help="print readings and post nothing")
    args = ap.parse_args()

    read = make_reader(args)
    samples = args.samples

    if args.print:
        while True:
            mean, sd, n = burst(read, samples)
            state = "FAULT (below 3.8 mA: no target in range, or open loop)" if mean < 3.8 else "ok"
            print(f"{mean:7.3f} mA  sd {sd:.4f}  n {n}  {state}", flush=True)
            time.sleep(0.5)

    base = os.environ.get("BIMS_URL", "").rstrip("/")
    key = os.environ.get("STATION_AGENT_KEY", "")
    tool = os.environ.get("METROLOGY_TOOL_ID", "")
    if not (base and key and tool):
        sys.exit("Set BIMS_URL, STATION_AGENT_KEY and METROLOGY_TOOL_ID (or use --print)")
    url = f"{base}/api/metrology/{tool}/laser"

    interval = 5.0
    while True:
        started = time.time()
        try:
            mean, sd, n = burst(read, samples)
            answer = post(url, key, {"mA": round(mean, 5), "sdMa": round(sd, 5), "n": n})
            interval = max(0.1, float(answer.get("intervalMs", 5000)) / 1000.0)
            samples = max(1, min(500, int(answer.get("samples", samples))))
        except urllib.error.HTTPError as e:
            print(f"BIMS answered {e.code}: {e.read().decode(errors='replace')[:200]}", file=sys.stderr, flush=True)
            interval = 5.0
        except Exception as e:  # sensor or network: keep going, the page shows the reading as stale
            print(f"{type(e).__name__}: {e}", file=sys.stderr, flush=True)
            interval = 5.0
        time.sleep(max(0.0, interval - (time.time() - started)))


if __name__ == "__main__":
    main()
