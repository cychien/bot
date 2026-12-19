"""Stage the runtime launcher on existing, awake machines without restarting their service."""
import argparse
import re
import subprocess
import tempfile

import project
import remote
import sprites2


def bootstrap(sprites, names, commit, archive):
    for name in names:
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", name) or name.startswith("bot-template"):
            raise sprites2.Failed("expected a bot or project machine name")
        machine = sprites.get(name)
        if not machine or machine.get("status") != "running":
            print(f"{name}: deferred until running")
            continue
        sprites.upload("uploading installer", name, project.HERE / "remote.py", project.REMOTE)
        sprites.guest("installing runtime", name, ["python3", "-I", project.REMOTE, "runtime", commit], stdin=archive)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--org")
    parser.add_argument("machine", nargs="+")
    args = parser.parse_args()
    git = ["git", "-C", str(project.ROOT)]
    commit = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
    with tempfile.NamedTemporaryFile() as archive:
        subprocess.run([*git, "archive", commit, *remote.RUNTIME_FILES], stdout=archive, check=True)
        bootstrap(sprites2.Sprites(project.Shell(), args.org or sprites2.default_org()), args.machine, commit, archive.name)


if __name__ == "__main__":
    main()
