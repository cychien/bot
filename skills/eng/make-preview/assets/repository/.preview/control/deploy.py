"""Build the exact head on Fly's remote builder into the repository's one image app, and release it to each target's
own app of this pull request. Nothing from the pull request runs here: its tree is a build context, and every Fly config
is written by this script outside it."""
from __future__ import annotations

import base64
import concurrent.futures
import io
import json
import re
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Callable

import health
from contracts import Declaration, Live, Plan, Released, Repository, Run, StageFailure, TargetSpec, Value
from fly import Fly

BOOT_DEADLINE_S = 300
MAX_TREE_BYTES = 1 << 30


class Obsolete(Exception):
    """The pull request closed or moved on while this run built it; its own run releases the new head."""


def _string(value: str) -> str:
    return json.dumps(value)


def build_config(app: str) -> str:
    return f"app = {_string(app)}\n"


def release_config(app: str, region: str, target: TargetSpec) -> str:
    """The whole Fly config of a target's app: one Machine that suspends when idle and starts on a request, no volume."""
    return "\n".join([
        f"app = {_string(app)}", f"primary_region = {_string(region)}", "",
        "[http_service]", f"  internal_port = {target.port}", "  force_https = true", '  auto_stop_machines = "suspend"',
        "  auto_start_machines = true", "  min_machines_running = 0", "",
        "[[vm]]", f'  memory = "{target.memory_mb}mb"', '  cpu_kind = "shared"', "  cpus = 1", ""])


def extract(archive: bytes, into: Path, strip_top: bool) -> Path:
    """Unpack a tar of the tree as data: no absolute path, no link out of it, no device, nothing executed. A GitHub
    tarball holds the tree under one top folder, which `strip_top` removes."""
    if len(archive) > MAX_TREE_BYTES:
        raise StageFailure("build", "the commit's tree is larger than a preview builds")
    try:
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:*") as tar:
            members = tar.getmembers()
            if strip_top:
                kept = []
                for member in members:
                    top, _, rest = member.name.partition("/")
                    if not rest:
                        continue
                    member.name = rest
                    if member.islnk():
                        member.linkname = member.linkname.partition("/")[2]
                    kept.append(member)
                members = kept
            tar.extractall(into, members=members, filter="data")
    except (tarfile.TarError, OSError) as e:
        raise StageFailure("build", f"the commit's tree holds an entry a preview will not unpack: {e}") from None
    return into


def image_digest(images_app: str, label: str, token: str, output: str) -> str:
    """The digest of the image just pushed under `label`: from the builder's push line when it prints one, else the
    registry's. Any other digest in the output, such as a pinned base image, is not it."""
    pushed = re.findall(re.escape(f"registry.fly.io/{images_app}:{label}") + r"@(sha256:[0-9a-f]{64})", output)
    if pushed:
        return pushed[-1]
    request = urllib.request.Request(f"https://registry.fly.io/v2/{images_app}/manifests/{label}", method="HEAD", headers={
        "Authorization": "Basic " + base64.b64encode(f"x:{token}".encode()).decode(), "Accept": ", ".join((
            "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json",
            "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"))})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            digest = response.headers.get("Docker-Content-Digest", "")
    except OSError:
        digest = ""
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise StageFailure("build", f"the registry did not say which image {label} is")
    return digest


def deploy(repository: Repository, plan: Plan, declaration: Declaration, tree: Path, run: Run, fly: Fly,
           still_current: Callable[[], bool], number: int | None = None, deadline_s: float = BOOT_DEADLINE_S) -> Released:
    """Every target built, released to its own app, and healthy at this head's revision. `number` names the apps (a
    throwaway number for make-preview's proof); `still_current` is asked before any app of the pull request is touched.
    Raises StageFailure for the first stage that failed, or Obsolete."""
    pr = plan.pull.number if number is None else number
    revision = f"{plan.pull.head}/{run.id}-{run.attempt}"
    scratch = Path(tempfile.mkdtemp(prefix="preview-fly-"))
    empty = scratch / "empty"
    empty.mkdir()
    try:
        known = fly.apps(repository.fly_org)
        fly.ensure_app(repository.images_app, repository.fly_org, known)
    except RuntimeError as e:
        raise StageFailure("build", str(e)) from None

    def build(target: TargetSpec) -> str:
        label = f"pr-{pr}-{target.name}-{plan.pull.head[:12]}-{run.id}-{run.attempt}"
        config = scratch / f"{target.name}.build.toml"
        config.write_text(build_config(repository.images_app))
        done = fly("deploy", str(tree / target.context), "--config", str(config), "--app", repository.images_app,
                   "--dockerfile", str(tree / target.dockerfile), "--build-only", "--push", "--remote-only",
                   "--image-label", label, timeout=1500)
        if done.code:
            raise StageFailure("build", f"target {target.name}: the image did not build; the run's log has the builder's output")
        return f"registry.fly.io/{repository.images_app}@{image_digest(repository.images_app, label, fly.token, done.output)}"

    def release(target: TargetSpec, image: str, first: bool) -> Live:
        app = repository.app(pr, target.name, first)
        config = scratch / f"{target.name}.fly.toml"
        config.write_text(release_config(app, repository.region, target))
        env = ["PREVIEW=1", f"PREVIEW_REVISION={revision}",
               *(f"{name}={value.text}" for name, value in target.environment if isinstance(value, Value))]
        done = fly("deploy", str(empty), "--config", str(config), "--app", app, "--image", image,
                   *(arg for pair in env for arg in ("--env", pair)), "--strategy", "immediate", "--ha=false", "--yes",
                   "--wait-timeout", "5m", timeout=900)
        if done.code:
            raise StageFailure("deploy", f"target {target.name}: Fly did not start the release; the run's log has its output")
        return Live(target.name, f"https://{app}.fly.dev", revision, target.surface)

    targets = declaration.targets
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(targets)) as pool:
        images = list(pool.map(build, targets))
        if not still_current():
            raise Obsolete()
        for i, target in enumerate(targets):
            try:
                fly.ensure_app(repository.app(pr, target.name, i == 0), repository.fly_org, known)
            except RuntimeError as e:
                raise StageFailure("deploy", str(e)) from None
        lives = list(pool.map(lambda args: release(*args), [(t, image, i == 0) for i, (t, image) in enumerate(zip(targets, images))]))
        deadline = time.monotonic() + deadline_s
        list(pool.map(lambda live: health.wait_ready(live, deadline), lives))
    return Released(revision, tuple(lives))
