#!/usr/bin/env python3
"""Lists where a .cpuprofile (written by `ewgl-run --profile DIR`) spent its time.

Usage: profile.py FILE.cpuprofile [COUNT]

Prints the total sampled time, the share of the idle and garbage collection
pseudo-functions, and the COUNT functions with the most self time.
"""
import collections
import json
import sys


def main():
    profile = json.load(open(sys.argv[1]))
    count = int(sys.argv[2]) if len(sys.argv) > 2 else 25
    nodes = {node["id"]: node for node in profile["nodes"]}
    self_time = collections.Counter()
    # V8 takes no samples while the thread is outside the engine (waiting in
    # the event loop), and the next sample then carries the whole gap.  A
    # sample stands for one sampling interval at most; the rest was not running.
    deltas = sorted(d for d in profile["timeDeltas"] if d > 0)
    interval = deltas[len(deltas) // 2] if deltas else 0
    waiting = 0
    for node_id, delta in zip(profile["samples"], profile["timeDeltas"]):
        if delta > 4 * interval:
            waiting += delta - interval
            delta = interval
        frame = nodes[node_id]["callFrame"]
        url = frame.get("url", "")
        where = url.rsplit("/", 1)[-1]
        self_time[(frame["functionName"] or "(anonymous)", where, frame.get("lineNumber", -1) + 1)] += delta
    total = sum(self_time.values())
    special = {name: sum(t for (n, _, _), t in self_time.items() if n == name) for name in ("(idle)", "(garbage collector)", "(program)")}
    busy = total - special["(idle)"]
    print(f"sampling interval {interval} us; running {total / 1000:.0f} ms, of which idle {special['(idle)'] / 1000:.0f} ms; "
          f"not running (waiting for events) {waiting / 1000:.0f} ms")
    print(f"of the busy time: garbage collector {100 * special['(garbage collector)'] / busy:.1f}%, "
          f"native code outside JavaScript frames (program) {100 * special['(program)'] / busy:.1f}%")
    print(f"{'self ms':>9}  {'busy %':>6}  function")
    for (name, where, line), time in self_time.most_common(count + 1):
        if name == "(idle)":
            continue
        print(f"{time / 1000:9.1f}  {100 * time / busy:6.1f}  {name}  {where}:{line}" if where else f"{time / 1000:9.1f}  {100 * time / busy:6.1f}  {name}")


if __name__ == "__main__":
    main()
