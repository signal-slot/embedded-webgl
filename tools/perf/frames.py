#!/usr/bin/env python3
"""Summarises a file written by `mbgl-run --frame-csv`.

Usage: frames.py FRAMES.csv [--csv OUT.csv]

For each part of the run (the rows between two marks) it prints the number of
frames, the frame rate, and the median, 95th and 99th percentile of
  script   the time in the page's animation frame callbacks (JavaScript and
           the WebGL calls it makes), and
  interval the time from the start of one frame to the start of the next.
A frame counts as late when its interval is more than 1.5 times 16.7 ms.
"""
import csv
import sys


def percentile(values, p):
    if not values:
        return float("nan")
    ordered = sorted(values)
    at = (len(ordered) - 1) * p / 100
    low = int(at)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (at - low)


def main():
    path = sys.argv[1]
    out_path = sys.argv[sys.argv.index("--csv") + 1] if "--csv" in sys.argv else None
    parts = []  # (name, [(start, script, present)])
    with open(path, newline="") as file:
        for row in csv.DictReader(file):
            if row["mark"]:
                parts.append((row["mark"], []))
            elif parts:
                parts[-1][1].append((float(row["start_ms"]), float(row["script_ms"]), float(row["present_ms"] or "nan"),
                                     float(row.get("gl_calls") or "nan"), float(row.get("gl_ms") or "nan")))
    header = ["part", "frames", "seconds", "fps", "script_p50", "script_p95", "script_p99", "script_max", "present_p50", "present_p95",
              "interval_p50", "interval_p95", "interval_p99", "late_frames", "gl_calls_p50", "gl_ms_p50", "gl_ms_p95"]
    rows = []
    for name, frames in parts:
        if len(frames) < 2:
            continue
        seconds = (frames[-1][0] - frames[0][0]) / 1000
        script = [f[1] for f in frames]
        present = [f[2] for f in frames if f[2] == f[2]]  # absent where the host cannot measure it
        interval = [b[0] - a[0] for a, b in zip(frames, frames[1:])]
        calls = [f[3] for f in frames if f[3] == f[3]]  # only the runtime counts its WebGL calls
        gl_ms = [f[4] for f in frames if f[4] == f[4]]
        rows.append([name, len(frames), f"{seconds:.2f}", f"{(len(frames) - 1) / seconds:.1f}" if seconds else "",
                     f"{percentile(script, 50):.2f}", f"{percentile(script, 95):.2f}", f"{percentile(script, 99):.2f}", f"{max(script):.2f}",
                     f"{percentile(present, 50):.2f}", f"{percentile(present, 95):.2f}",
                     f"{percentile(interval, 50):.2f}", f"{percentile(interval, 95):.2f}", f"{percentile(interval, 99):.2f}",
                     sum(1 for value in interval if value > 25)]
                    + [f"{percentile(gl, p):.{digits}f}" if gl else "" for gl, p, digits in ((calls, 50, 0), (gl_ms, 50, 2), (gl_ms, 95, 2))])
    widths = [max(len(str(row[i])) for row in [header] + rows) for i in range(len(header))]
    for row in [header] + rows:
        print("  ".join(str(cell).rjust(width) if i else str(cell).ljust(width) for i, (cell, width) in enumerate(zip(row, widths))))
    if out_path:
        with open(out_path, "w", newline="") as file:
            csv.writer(file).writerows([header] + rows)


if __name__ == "__main__":
    main()
