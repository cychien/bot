#!/usr/bin/env python3
"""bench: run two commands alternately and say whether they differ by more than their run-to-run variation.

usage:
  bench.py ab --a CMD --b CMD --out RUNS.tsv [--a-dir DIR] [--b-dir DIR] [--runs N] [--warmup N]
              [--metric-regex REGEX] [--timeout S]

Runs the warmup rounds, then N rounds of A then B, so warmup, caches, and drift favor neither side. Each run's metric is
the last match of REGEX's one group in the run's output (stdout and stderr), or the run's wall seconds without a regex.
A run that exits non-zero, times out, or prints no match is a failed run and counts toward neither side's statistics.

Prints the preflight (load average, cores, and the busiest processes when the load passes half the cores), each side's
median, range, run count, and failed runs, then B - A and whether that gap is outside the run-to-run variation (the
wider of the two ranges), with the two-sided exact rank-sum p-value. Every run, warmup included, is a row of RUNS.tsv,
and each run's output is saved in RUNS.logs/.

Exit codes: 0 every run succeeded, 1 some run failed, 2 usage error.
"""
import argparse
import collections
import os
import pathlib
import re
import signal
import statistics
import subprocess
import sys
import time

TSV_HEADER = ["phase", "round", "side", "exit", "wall_s", "metric", "error", "log"]
BUSIEST = 5


def number(x):
    return f"{x:.6g}"


def preflight():
    load = os.getloadavg()
    cores = os.cpu_count() or 1
    lines = [f"preflight: load {' '.join(f'{v:.2f}' for v in load)} (1, 5, 15 min) on {cores} cores"]
    if load[0] > cores / 2:
        lines.append(f"loaded: the 1-minute load passes half the cores; busiest: {', '.join(busiest())}")
    return lines


def busiest():
    try:
        out = subprocess.run(["ps", "-Ao", "pcpu=,pid=,comm="], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError) as e:
        return [f"ps failed ({e})"]
    rows = []
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and int(parts[1]) != os.getpid():
            rows.append((float(parts[0]), parts[1], os.path.basename(parts[2].strip())))
    rows.sort(reverse=True)
    return [f"{name} {cpu:.0f}% (pid {pid})" for cpu, pid, name in rows[:BUSIEST]]


def run_once(command, cwd, log_path, timeout):
    with open(log_path, "wb") as log:
        start = time.perf_counter()
        proc = subprocess.Popen(command, shell=True, cwd=cwd, stdout=log, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, start_new_session=True)
        try:
            code = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            return None, time.perf_counter() - start
        return code, time.perf_counter() - start


def measure(code, wall, log_path, regex):
    if code is None:
        return None, "timed out"
    if code != 0:
        return None, f"exit {code}"
    if regex is None:
        return wall, ""
    matches = regex.findall(log_path.read_text(errors="replace"))
    if not matches:
        return None, "no match for the metric regex"
    try:
        return float(matches[-1].replace(",", "")), ""
    except ValueError:
        return None, f"metric {matches[-1]!r} is not a number"


def rank_sum_p(a, b):
    """Two-sided exact p-value of the Wilcoxon rank-sum test, with midranks for ties."""
    pooled = sorted(a + b)
    doubled_rank = {}
    i = 0
    while i < len(pooled):
        j = i
        while j < len(pooled) and pooled[j] == pooled[i]:
            j += 1
        doubled_rank[pooled[i]] = i + 1 + j
        i = j
    observed = sum(doubled_rank[v] for v in a)
    ways = [collections.Counter() for _ in range(len(a) + 1)]
    ways[0][0] = 1
    for rank in (doubled_rank[v] for v in pooled):
        for k in range(len(a), 0, -1):
            for total, count in ways[k - 1].items():
                ways[k][total + rank] += count
    dist = ways[len(a)]
    everything = sum(dist.values())
    low = sum(c for s, c in dist.items() if s <= observed) / everything
    high = sum(c for s, c in dist.items() if s >= observed) / everything
    return min(1.0, 2 * min(low, high))


def summary(side, values, failed):
    if not values:
        return f"{side}  no successful runs  failed {failed}"
    return (f"{side}  median {number(statistics.median(values))}  range {number(min(values))}-{number(max(values))}"
            f"  runs {len(values)}  failed {failed}")


def verdict(a, b):
    if not a or not b:
        return "B - A  none: a side has no successful runs"
    median_a, median_b = statistics.median(a), statistics.median(b)
    gap = median_b - median_a
    variation = max(max(a) - min(a), max(b) - min(b))
    relative = f" ({gap / median_a:+.1%})" if median_a else ""
    where = "outside" if abs(gap) > variation else "inside"
    return (f"B - A  {'+' if gap >= 0 else ''}{number(gap)}{relative}  {where} the run-to-run variation "
            f"(widest range {number(variation)}), rank-sum p={rank_sum_p(a, b):.3g}")


def cmd_ab(args):
    regex = None
    if args.metric_regex is not None:
        regex = re.compile(args.metric_regex)
        if regex.groups != 1:
            sys.exit("bench: --metric-regex needs exactly one capture group, the metric")
    for flag, directory in (("--a-dir", args.a_dir), ("--b-dir", args.b_dir)):
        if directory and not os.path.isdir(directory):
            sys.exit(f"bench: {flag} {directory} is not a directory")
    out = pathlib.Path(args.out)
    logs = out.with_name(out.stem + ".logs")
    logs.mkdir(parents=True, exist_ok=True)
    for old in logs.glob("*.log"):
        old.unlink()

    for line in preflight():
        print(line, flush=True)
    print(f"metric: {'last match of ' + args.metric_regex if regex else 'wall seconds'}", flush=True)

    sides = {"A": (args.a, args.a_dir), "B": (args.b, args.b_dir)}
    values = {"A": [], "B": []}
    failures = []
    plan = [("warmup", r) for r in range(1, args.warmup + 1)] + [("measured", r) for r in range(1, args.runs + 1)]
    with open(out, "w") as tsv:
        tsv.write("\t".join(TSV_HEADER) + "\n")
        for phase, round_ in plan:
            for side, (command, cwd) in sides.items():
                log_path = logs / f"{phase}-{round_}-{side}.log"
                code, wall = run_once(command, cwd, log_path, args.timeout)
                metric, error = measure(code, wall, log_path, regex)
                row = [phase, round_, side, "timeout" if code is None else code, f"{wall:.6f}",
                       "" if metric is None else repr(metric), error, log_path]
                tsv.write("\t".join(map(str, row)) + "\n")
                tsv.flush()
                if phase == "measured":
                    if error:
                        failures.append(f"{side} round {round_}: {error} ({log_path})")
                    else:
                        values[side].append(metric)

    for side in sides:
        print(summary(side, values[side], sum(f.startswith(side + " ") for f in failures)))
    for failure in failures:
        print(f"failed: {failure}")
    print(verdict(values["A"], values["B"]))
    print(f"runs: {out}")
    return 1 if failures else 0


def main():
    parser = argparse.ArgumentParser(prog="bench.py", description="Measure commands, alternating the sides.")
    sub = parser.add_subparsers(dest="mode", required=True)
    ab = sub.add_parser("ab", help="run A and B alternately and compare them")
    ab.add_argument("--a", required=True, metavar="CMD", help="side A's shell command, such as the base")
    ab.add_argument("--b", required=True, metavar="CMD", help="side B's shell command, such as the change")
    ab.add_argument("--a-dir", metavar="DIR", help="side A's working directory (default: the current one)")
    ab.add_argument("--b-dir", metavar="DIR", help="side B's working directory (default: the current one)")
    ab.add_argument("--runs", type=int, default=5, help="measured runs per side (default %(default)d)")
    ab.add_argument("--warmup", type=int, default=1, help="unmeasured rounds before them (default %(default)d)")
    ab.add_argument("--metric-regex", metavar="REGEX",
                    help="a regex whose one group is the metric in each run's output; omit it to measure wall seconds")
    ab.add_argument("--timeout", type=float, metavar="S", help="seconds after which a run fails (default: none)")
    ab.add_argument("--out", required=True, metavar="RUNS.tsv", help="where to write every run")
    args = parser.parse_args()
    if args.runs < 1 or args.warmup < 0:
        parser.error("--runs must be at least 1 and --warmup at least 0")
    sys.exit(cmd_ab(args))


if __name__ == "__main__":
    main()
