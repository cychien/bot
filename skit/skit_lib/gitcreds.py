"""git's credential helper for https://github.com through the gateway (`land.py credential`), so a bot's Sprite clones
any repository the land App is installed on. Set only on a machine where git has no credential helper at all, such as a
Sprite: a person's own login (gh, a keychain) is never replaced."""
import subprocess

from . import agents

HELPER = "credential.https://github.com.helper"
USE_PATH = "credential.https://github.com.useHttpPath"


def command():
    return f"!python3 {agents.store() / 'land' / 'scripts' / 'land.py'} credential"


def _config(*args):
    return subprocess.run(["git", "config", "--global", *args], capture_output=True, text=True)


def _helpers():
    listed = _config("--get-regexp", r"^credential\..*helper$").stdout.splitlines()
    return [line.split(" ", 1)[1] if " " in line else "" for line in listed]


def ensure(data):
    """Set the helper when land is installed and git has none; a line saying so, or None."""
    if "land" not in data["skills"]:
        return None
    helpers = _helpers()
    if helpers:
        return None
    _config(HELPER, command())
    _config(USE_PATH, "true")
    return "git: credentials for https://github.com come from the gateway"


def remove():
    if _config("--get", HELPER).stdout.strip() == command():
        _config("--unset", HELPER)
        _config("--unset", USE_PATH)
