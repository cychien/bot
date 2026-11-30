#!/usr/bin/env python3
"""Generate raster images with Codex's built-in image_gen tool, from a prompt and optional style references, and save
them where the caller asks. One image_gen call per variant; the files are copied out of Codex's own output folder, so
they land at the requested paths whatever the Codex agent says. Stdlib only."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

CODEX_HOME = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
SECONDS_PER_VARIANT = 600
INSTRUCTIONS = """Use your built-in image_gen tool, not the CLI fallback and not code. Make {variants} separate image_gen call(s), one image per call, each a fresh take on the brief below.
{references}Do not edit, copy, move, or describe the files afterwards: the caller collects them. When done, reply with only the word DONE.

Brief:
{brief}"""


def run_codex(prompt, references, workdir, model, timeout):
    """(exit code or None when it timed out, stdout, stderr, thread id, start time) of one codex exec run."""
    command = ["codex", "exec", "--skip-git-repo-check", "--ephemeral", "--json", "-s", "read-only", "-C", str(workdir)]
    if model:
        command += ["-m", model]
    for reference in references:
        command += ["-i", str(reference)]
    command.append("-")
    started = time.time()
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                               start_new_session=True)
    try:
        stdout, stderr = process.communicate(prompt, timeout=timeout)
        code = process.returncode
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        stdout, stderr = process.communicate()
        code = None
    thread = None
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("type") == "thread.started":
            thread = event.get("thread_id")
    return code, stdout, stderr, thread, started


def generated(thread, started):
    """The images Codex wrote for this run: its thread's folder when known, else any written since the run started."""
    root = CODEX_HOME / "generated_images"
    folders = [root / thread] if thread and (root / thread).is_dir() else [p for p in root.glob("*") if p.is_dir()]
    found = [f for folder in folders for f in folder.glob("*.png") if f.stat().st_mtime >= started - 1]
    return sorted(found, key=lambda f: f.stat().st_mtime)


def targets(out, count):
    out = Path(out)
    if count == 1:
        return [out]
    return [out.with_name(f"{out.stem}-v{i}{out.suffix}") for i in range(1, count + 1)]


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out", required=True, help="where to save the image; with --variants N, <name>-v1.png ... -vN.png")
    brief = p.add_mutually_exclusive_group(required=True)
    brief.add_argument("--prompt", help="the image brief")
    brief.add_argument("--prompt-file", help="a file holding the image brief")
    p.add_argument("--ref", action="append", default=[], help="a style or composition reference image; repeatable")
    p.add_argument("--variants", type=int, default=1, help="how many separate takes to generate (default 1)")
    p.add_argument("--model", help="the Codex model that drives the tool, when not the configured default")
    p.add_argument("--force", action="store_true", help="overwrite existing files at the output paths")
    p.add_argument("--timeout", type=float, help=f"seconds before codex is stopped (default {SECONDS_PER_VARIANT} per variant)")
    args = p.parse_args(argv)

    if shutil.which("codex") is None:
        sys.exit("image-gen needs the Codex CLI (`codex`) on PATH, signed in")
    if args.variants < 1:
        sys.exit("--variants must be 1 or more")
    paths = targets(args.out, args.variants)
    existing = [str(path) for path in paths if path.exists()]
    if existing and not args.force:
        sys.exit(f"would overwrite {', '.join(existing)}; pass --force, or choose another --out")
    references = [Path(r).resolve() for r in args.ref]
    missing = [str(r) for r in references if not r.is_file()]
    if missing:
        sys.exit(f"reference image not found: {', '.join(missing)}")
    text = Path(args.prompt_file).read_text() if args.prompt_file else args.prompt
    roles = "".join(f"The attached image {i} is a style reference: match its art style, medium, and texture, not its subject.\n"
                    for i in range(1, len(references) + 1))
    prompt = INSTRUCTIONS.format(variants=args.variants, references=roles, brief=text.strip())

    workdir = Path(args.out).resolve().parent
    workdir.mkdir(parents=True, exist_ok=True)
    timeout = args.timeout or SECONDS_PER_VARIANT * args.variants
    code, stdout, stderr, thread, started = run_codex(prompt, references, workdir, args.model, timeout)
    images = generated(thread, started)
    if code is None and len(images) < len(paths):
        sys.exit(f"codex did not finish within {timeout:g}s and made {len(images)} image(s) of {len(paths)} asked; it was stopped and "
                 "nothing saved. Run it again, with fewer --variants or a larger --timeout.")
    if code and not images:
        sys.exit(f"codex exited {code}: {(stderr or stdout).strip()[-800:]}")
    if len(images) < len(paths):
        sys.exit(f"codex made {len(images)} image(s) of {len(paths)} asked; nothing saved. Its last output:\n{stdout.strip()[-800:]}")
    for source, path in zip(images[-len(paths):], paths):
        shutil.copyfile(source, path)
        print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
