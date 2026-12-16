#!/usr/bin/env python3
"""Run the whole test suite in parallel: each test class, cut into batches of at most --batch tests, runs in its own
process, the largest batches first, on every CPU. Same tests and same result as `python3 -m unittest discover -s tests`.

usage: test.py [--jobs N] [--batch N] [pattern ...]

A pattern keeps only the tests whose id contains it, such as `test_verify` or `Leftovers`. Prints each failing batch's
output in full, then the totals; exits 1 when any test fails.
"""
import argparse
import concurrent.futures
import os
import pathlib
import re
import signal
import subprocess
import sys
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
TESTS = ROOT / "tests"
RAN = re.compile(r"^Ran (\d+) tests? in", re.M)
BATCH_TIMEOUT_S = 300
OUTCOME = re.compile(r"^(OK|FAILED)(?: \((.*)\))?$", re.M)


def test_ids(patterns):
    """Every test id under tests/, in loader order, keeping those that contain any pattern."""
    sys.path.insert(0, str(TESTS))
    suite = unittest.defaultTestLoader.discover(str(TESTS), top_level_dir=str(TESTS))

    def flat(s):
        for t in s:
            yield from flat(t) if isinstance(t, unittest.TestSuite) else [t]

    broken = [t for t in flat(suite) if t.__class__.__name__ in ("_FailedTest", "ModuleImportFailure")]
    if broken:
        sys.exit("cannot load: " + ", ".join(t.id() for t in broken))
    ids = [t.id() for t in flat(suite)]
    return [i for i in ids if not patterns or any(p in i for p in patterns)]


def batches(ids, size):
    """The ids grouped by class and cut into batches of at most `size`, largest first."""
    by_class = {}
    for test_id in ids:
        by_class.setdefault(test_id.rsplit(".", 1)[0], []).append(test_id)
    cut = [tests[i:i + size] for tests in by_class.values() for i in range(0, len(tests), size)]
    return sorted(cut, key=len, reverse=True)


CALLER_ROLE = frozenset({"AUTORUN_DELEGATE", "AUTORUN_BOUNDARY_PID", "AUTORUN_RUN"})
MACHINE_GATEWAY = frozenset({"BOT_GATEWAY_URL", "BOT_TOKEN", "SKILLS_GATEWAY_URL", "SKILLS_GATEWAY_TOKEN", "BOT_RUN_TOKEN", "SKILLS_RUN_TOKEN"})


def run(batch, timeout=BATCH_TIMEOUT_S):
    started = time.time()
    # Hooks under test must never send this machine's real telemetry, reach its gateway, nor see the calling agent's run
    # or delegate role.
    env = {k: v for k, v in os.environ.items() if k not in CALLER_ROLE | MACHINE_GATEWAY}
    env.update(BOT_TELEMETRY="0", PYTHONPATH=os.pathsep.join(filter(None, [str(TESTS), os.environ.get("PYTHONPATH")])))
    # Its own process group, so a hung batch is killed with every process it started, which would hold its output open.
    child = subprocess.Popen([sys.executable, "-m", "unittest", "-q", *batch], cwd=ROOT, env=env, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        out, err = child.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        out, err = child.communicate()
        return batch, 1, f"{(out + err).rstrip()}\nTimed out after {timeout}s, still running one of: {', '.join(batch)}", time.time() - started
    return batch, child.returncode, out + err, time.time() - started


def counts(output):
    ran = RAN.search(output)
    outcome = OUTCOME.search(output)
    parts = (outcome.group(2) or "").split(", ") if outcome else []
    return int(ran.group(1)) if ran else 0, {k: int(v) for k, v in (p.split("=") for p in parts if "=" in p)}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--jobs", type=int, default=os.cpu_count() or 4)
    parser.add_argument("--batch", type=int, default=12)
    parser.add_argument("patterns", nargs="*")
    args = parser.parse_args()
    started = time.time()
    work = batches(test_ids(args.patterns), args.batch)
    if not work:
        sys.exit("no tests match")
    total, outcomes, failed, slowest = 0, {}, [], (0.0, "")
    with concurrent.futures.ThreadPoolExecutor(args.jobs) as pool:
        for batch, code, output, took in pool.map(run, work):
            ran, details = counts(output)
            total += ran
            for k, v in details.items():
                outcomes[k] = outcomes.get(k, 0) + v
            if code:
                failed.append((batch, output))
            slowest = max(slowest, (took, batch[0].rsplit(".", 1)[0]))
    for batch, output in failed:
        print(f"======== {batch[0].rsplit('.', 1)[0]} ({len(batch)} tests)\n{output}")
    summary = ", ".join(f"{k}={v}" for k, v in sorted(outcomes.items()))
    print(f"Ran {total} tests in {time.time() - started:.1f}s across {len(work)} batches on {args.jobs} jobs; "
          f"slowest batch {slowest[0]:.1f}s ({slowest[1]})")
    print(("FAILED" if failed else "OK") + (f" ({summary})" if summary else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
