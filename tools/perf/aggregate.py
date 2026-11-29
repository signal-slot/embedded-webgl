#!/usr/bin/env python3
"""Puts the runs of tools/perf/run.sh side by side.

Usage: aggregate.py BUILD_PERF_DIR PREFIX...     e.g. aggregate.py build/perf streets-runtime streets-webengine

For every prefix it reads the directories PREFIX-1, PREFIX-2, ... and prints,
per measure, the median over the runs with the smallest and the largest value.
Measures: the times the tour reports, the memory and CPU time of the process
tree after loading and after the tour, and per part of the tour the frame
rate and the median and 95th percentile of the time in the page's callbacks.
"""
import csv
import glob
import json
import os
import re
import statistics
import sys


def read_run(directory):
    values = {}
    memory = []
    for line in open(os.path.join(directory, "run.log"), errors="replace"):
        found = re.search(r"result (\w+) (.*)", line)
        if found and re.fullmatch(r"-?\d+(\.\d+)?", found.group(2).strip()):
            values[found.group(1)] = float(found.group(2))
        if found and found.group(2).startswith("{"):
            memory.append(json.loads(found.group(2)))  # the runtime reports its own process
        found = re.search(r"memory\s+(\{.*\})", line)
        if found:
            memory.append(json.loads(found.group(1)))  # the reference prints the process tree
    for name, sample in zip(("after_load", "after_tour"), memory):
        values[f"pss_mb_{name}"] = sample["pssKb"] / 1024
        values[f"rss_mb_{name}"] = sample["rssKb"] / 1024
        values[f"cpu_s_{name}"] = sample["cpuMs"] / 1000
        values["processes"] = sample.get("processes", 1)
    summary = os.path.join(directory, "summary.csv")
    if os.path.exists(summary):
        for row in csv.DictReader(open(summary)):
            if row["part"].endswith("-settle") or row["part"] in ("load", "end"):
                continue
            values[f"{row['part']} fps"] = float(row["fps"])
            values[f"{row['part']} script_p50"] = float(row["script_p50"])
            values[f"{row['part']} script_p95"] = float(row["script_p95"])
            values[f"{row['part']} late"] = float(row["late_frames"])
    return values


def main():
    root = sys.argv[1]
    columns = {}
    for prefix in sys.argv[2:]:
        runs = [read_run(d) for d in sorted(glob.glob(os.path.join(root, prefix + "-[0-9]*"))) if os.path.exists(os.path.join(d, "run.log"))]
        columns[f"{prefix} (n={len(runs)})"] = runs
    names = []
    for runs in columns.values():
        for run in runs:
            for name in run:
                if name not in names:
                    names.append(name)
    header = ["measure"] + list(columns)
    rows = []
    for name in names:
        row = [name]
        for runs in columns.values():
            samples = [run[name] for run in runs if name in run]
            row.append(f"{statistics.median(samples):.1f} ({min(samples):.1f}-{max(samples):.1f})" if samples else "")
        rows.append(row)
    widths = [max(len(r[i]) for r in [header] + rows) for i in range(len(header))]
    for row in [header] + rows:
        print("  ".join(cell.ljust(width) for cell, width in zip(row, widths)))


if __name__ == "__main__":
    main()
