#!/usr/bin/env python3
"""Sends the app to its people.

  release.py testflight [ios] [mac]   Builds, signs and uploads. Without a name, both.
  release.py check [ios] [mac]        Builds and signs the same way, and uploads nothing.
  release.py dmg                      A Mac app without Apple's signature, for a machine that cannot wait for one.
"""
import datetime
import os
import pathlib
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

HERE = pathlib.Path(__file__).resolve().parent.parent
LOCAL = HERE / "Config/Local.xcconfig"
KEYS = pathlib.Path.home() / ".appstoreconnect/private_keys"
OUT = HERE / "build"
PLATFORMS = {"ios": "iOS", "mac": "macOS"}
XCODE = {"DEVELOPER_DIR": "/Applications/Xcode.app/Contents/Developer", **os.environ}


def build_number():
    now = datetime.datetime.now(datetime.timezone.utc)
    return f"{now:%Y%m%d}.{now.hour * 60 + now.minute}"


def run(name, *command):
    log = OUT / f"{name}.log"
    with log.open("w") as out:
        failed = subprocess.run(command, cwd=HERE, env=XCODE, stdout=out, stderr=subprocess.STDOUT).returncode
    if failed:
        errors = dict.fromkeys(line.strip() for line in log.read_text(errors="replace").splitlines() if "error:" in line)
        raise SystemExit("\n".join([f"{name} failed, see {log}", *list(errors)[:10]]))


def archive(platform, build, *more):
    path = OUT / f"{platform}.xcarchive"
    shutil.rmtree(path, ignore_errors=True)
    run(
        f"{platform}-archive", "xcodebuild", "archive", "-project", "Bucky.xcodeproj", "-scheme", "Bucky",
        "-destination", f"generic/platform={PLATFORMS[platform]}", "-archivePath", str(path),
        "-derivedDataPath", str(OUT / f"derived-{platform}"), "-skipPackagePluginValidation",
        f"CURRENT_PROJECT_VERSION={build}", *more,
    )
    return path


def declare(app, team):
    """Xcode signs an iPhone build for development only for a team with a registered iPhone. An unsigned one carries no
    entitlements, and the upload signs with those it finds: so they go in with a signature of nobody."""
    for bundle, wanted in [*((extension, "Extension") for extension in sorted(app.glob("PlugIns/*.appex"))), (app, "App")]:
        text = (HERE / f"Config/{wanted}.entitlements").read_text()
        for name, value in {
            "AppIdentifierPrefix": f"{team}.", "BUCKY_BUNDLE_ID": "com.hirebucky.app", "BUCKY_APP_GROUP": "group.com.hirebucky.app",
        }.items():
            text = text.replace(f"$({name})", value)
        with tempfile.NamedTemporaryFile("w", suffix=".entitlements") as entitlements:
            entitlements.write(text)
            entitlements.flush()
            run("ios-declare", "codesign", "--force", "--sign", "-", "--entitlements", entitlements.name, str(bundle))


def signer():
    settings = dict(re.findall(r"^(\w+)\s*=\s*(\S+)", LOCAL.read_text(), re.M)) if LOCAL.exists() else {}
    team, issuer = settings.get("DEVELOPMENT_TEAM"), settings.get("APP_STORE_CONNECT_ISSUER")
    keys = sorted(KEYS.glob("AuthKey_*.p8"))
    missing = [
        what for what, found in (
            (f"DEVELOPMENT_TEAM in {LOCAL}", team),
            (f"APP_STORE_CONNECT_ISSUER in {LOCAL}", issuer),
            (f"one App Store Connect key, AuthKey_<ID>.p8, in {KEYS}", len(keys) == 1),
        ) if not found
    ]
    if missing:
        raise SystemExit("Missing, see README.md > Release it:\n- " + "\n- ".join(missing))
    return team, [
        "-allowProvisioningUpdates", "-authenticationKeyPath", str(keys[0]),
        "-authenticationKeyID", keys[0].stem.removeprefix("AuthKey_"), "-authenticationKeyIssuerID", issuer,
    ]


def testflight(platforms, uploads=True):
    team, access = signer()
    build = build_number()

    def send(platform):
        if platform == "ios":
            made = archive(platform, build, "CODE_SIGNING_ALLOWED=NO")
            declare(made / "Products/Applications/Bucky.app", team)
        else:
            made = archive(platform, build, *access)
        with tempfile.NamedTemporaryFile(suffix=".plist") as options:
            plistlib.dump({"method": "app-store-connect", "destination": "upload" if uploads else "export", "teamID": team, "signingStyle": "automatic"}, options)
            options.flush()
            run(
                f"{platform}-upload", "xcodebuild", "-exportArchive", "-archivePath", str(made), "-exportPath", str(OUT / f"{platform}-export"),
                "-exportOptionsPlist", options.name, *access,
            )
        outcome = "is uploaded. Apple takes some minutes before TestFlight offers it" if uploads else "is signed for TestFlight, and not uploaded"
        print(f"{PLATFORMS[platform]}: build {build} {outcome}.", flush=True)

    with ThreadPoolExecutor() as pool:
        list(pool.map(send, platforms))


def dmg():
    """Local.xcconfig may name a team, whose entitlements do not start without its signature: the settings go back here."""
    made = archive(
        "mac", build_number(), "DEVELOPMENT_TEAM=", "CODE_SIGN_IDENTITY=-", "BUCKY_BUNDLE_ID=com.hirebucky.app.dev", "BUCKY_APP_GROUP=",
        "BUCKY_URL_SCHEME=bucky-dev", "BUCKY_APP_ENTITLEMENTS=Config/Unsigned.entitlements", "BUCKY_EXTENSION_ENTITLEMENTS=Config/Unsigned.entitlements",
    )
    image = OUT / "Bucky-native.dmg"
    with tempfile.TemporaryDirectory() as folder:
        shutil.copytree(made / "Products/Applications/Bucky.app", f"{folder}/Bucky.app", symlinks=True)
        pathlib.Path(folder, "Applications").symlink_to("/Applications")
        run("mac-dmg", "hdiutil", "create", "-volname", "Bucky", "-srcfolder", folder, "-format", "UDZO", "-ov", str(image))
    print(image)


def main(arguments):
    OUT.mkdir(exist_ok=True)
    match arguments:
        case ["testflight", *names] if set(names) <= set(PLATFORMS):
            testflight(names or list(PLATFORMS))
        case ["check", *names] if set(names) <= set(PLATFORMS):
            testflight(names or list(PLATFORMS), uploads=False)
        case ["dmg"]:
            dmg()
        case _:
            raise SystemExit(__doc__)


main(sys.argv[1:])
