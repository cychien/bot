#!/usr/bin/env python3
"""Writes Bucky.xcodeproj. The folders of each target are synchronized, so files need no entry: run this only to change
targets, settings or packages."""
import hashlib
import pathlib

HERE = pathlib.Path(__file__).resolve().parent.parent


def uid(name):
    return hashlib.sha256(name.encode()).hexdigest()[:24].upper()


objects = {}


def add(isa, name, /, **fields):
    objects[uid(name)] = (name, {"isa": isa, **fields})
    return uid(name)


APP, SHARE, NOTIFY, TESTS = "Bucky", "BuckyShare", "BuckyNotifications", "BuckyUITests"

kit = add("XCLocalSwiftPackageReference", "package BuckyKit", relativePath="BuckyKit")
terminal = add(
    "XCRemoteSwiftPackageReference", "package SwiftTerm", repositoryURL="https://github.com/migueldeicaza/SwiftTerm.git",
    requirement={"kind": "upToNextMinorVersion", "minimumVersion": "1.21.0"},
)
shared = add("PBXFileSystemSynchronizedRootGroup", "folder Shared", path="Shared", sourceTree="<group>")
config = add("PBXFileSystemSynchronizedRootGroup", "folder Config", path="Config", sourceTree="<group>")


def configurations(name, base, settings):
    made = []
    for kind in ("Debug", "Release"):
        fields = {"name": kind, "buildSettings": {**settings, **(DEBUG if kind == "Debug" and base else RELEASE if base else {})}}
        if base:
            fields["baseConfigurationReferenceAnchor"] = config
            fields["baseConfigurationReferenceRelativePath"] = "Shared.xcconfig"
        made.append(add("XCBuildConfiguration", f"{name} {kind}", **fields))
    return add("XCConfigurationList", f"{name} configurations", buildConfigurations=made, defaultConfigurationIsVisible=0, defaultConfigurationName="Release")


DEBUG = {
    "ONLY_ACTIVE_ARCH": "YES",
    "COPY_PHASE_STRIP": "NO",
    "ENABLE_TESTABILITY": "YES",
    "DEBUG_INFORMATION_FORMAT": "dwarf",
    "GCC_OPTIMIZATION_LEVEL": 0,
    "SWIFT_OPTIMIZATION_LEVEL": "-Onone",
    "SWIFT_ACTIVE_COMPILATION_CONDITIONS": "DEBUG $(inherited)",
}
RELEASE = {"DEBUG_INFORMATION_FORMAT": "dwarf-with-dsym", "SWIFT_COMPILATION_MODE": "wholemodule", "VALIDATE_PRODUCT": "YES"}


def linked(name, products):
    dependencies = [add("XCSwiftPackageProductDependency", f"{p} of {name}", productName=p, **({"package": source} if source else {})) for p, source in products]
    return dependencies, [add("PBXBuildFile", f"{p} in {name}", productRef=d) for (p, _), d in zip(products, dependencies)]


KIT = [("BuckyKit", None)]


def target(name, kind, folder, product, settings, embeds=(), needs=(), packages=KIT, plist=None, also=()):
    exceptions = []
    if plist:
        exceptions = [add("PBXFileSystemSynchronizedBuildFileExceptionSet", f"exceptions {name}", membershipExceptions=[plist], target=uid(f"target {name}"))]
    root = add("PBXFileSystemSynchronizedRootGroup", f"folder {folder}", path=folder, sourceTree="<group>", **({"exceptions": exceptions} if exceptions else {}))
    out = add("PBXFileReference", f"product {name}", explicitFileType=kind[1], includeInIndex=0, path=product, sourceTree="BUILT_PRODUCTS_DIR")
    products, frameworks = linked(name, packages)
    phases = [
        add("PBXSourcesBuildPhase", f"sources {name}", buildActionMask=2147483647, files=[], runOnlyForDeploymentPostprocessing=0),
        add("PBXFrameworksBuildPhase", f"frameworks {name}", buildActionMask=2147483647, files=frameworks, runOnlyForDeploymentPostprocessing=0),
        add("PBXResourcesBuildPhase", f"resources {name}", buildActionMask=2147483647, files=[], runOnlyForDeploymentPostprocessing=0),
    ]
    if embeds:
        files = [add("PBXBuildFile", f"embed {e}", fileRef=uid(f"product {e}"), settings={"ATTRIBUTES": ["RemoveHeadersOnCopy"]}) for e in embeds]
        phases.append(add("PBXCopyFilesBuildPhase", f"embed extensions {name}", buildActionMask=2147483647, dstPath="", dstSubfolderSpec=13, files=files, name="Embed Foundation Extensions", runOnlyForDeploymentPostprocessing=0))
    dependencies = []
    for need in needs:
        proxy = add("PBXContainerItemProxy", f"proxy {name} {need}", containerPortal=uid("project"), proxyType=1, remoteGlobalIDString=uid(f"target {need}"), remoteInfo=need)
        dependencies.append(add("PBXTargetDependency", f"dependency {name} {need}", target=uid(f"target {need}"), targetProxy=proxy))
    add(
        "PBXNativeTarget", f"target {name}", name=name, productName=name, productType=kind[0], productReference=out,
        buildConfigurationList=configurations(f"target {name}", False, settings), buildPhases=phases, buildRules=[],
        dependencies=dependencies, fileSystemSynchronizedGroups=[root, *also], packageProductDependencies=products,
    )
    return root


EXTENSION = ("com.apple.product-type.app-extension", "wrapper.app-extension")


def extension(name, folder, suffix, also=()):
    return target(name, EXTENSION, folder, f"{name}.appex", {
        "PRODUCT_NAME": name,
        "PRODUCT_BUNDLE_IDENTIFIER": f"$(BUCKY_BUNDLE_ID).{suffix}",
        "INFOPLIST_FILE": f"{folder}/Info.plist",
        "CODE_SIGN_ENTITLEMENTS": "$(BUCKY_EXTENSION_ENTITLEMENTS)",
        "APPLICATION_EXTENSION_API_ONLY": "YES",
        "SKIP_INSTALL": "YES",
        "LD_RUNPATH_SEARCH_PATHS": ["$(inherited)", "@executable_path/Frameworks", "@executable_path/../../Frameworks", "@executable_path/../../../../Frameworks"],
    }, plist="Info.plist", also=also)


roots = [
    target(APP, ("com.apple.product-type.application", "wrapper.application"), "Bucky", "Bucky.app", {
        "PRODUCT_NAME": "Bucky",
        "PRODUCT_BUNDLE_IDENTIFIER": "$(BUCKY_BUNDLE_ID)",
        "INFOPLIST_FILE": "Bucky/Info.plist",
        "CODE_SIGN_ENTITLEMENTS": "$(BUCKY_APP_ENTITLEMENTS)",
        "ASSETCATALOG_COMPILER_APPICON_NAME": "AppIcon",
        "ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME": "AccentColor",
        "LD_RUNPATH_SEARCH_PATHS": ["$(inherited)", "@executable_path/Frameworks", "@executable_path/../Frameworks"],
    }, embeds=[SHARE, NOTIFY], needs=[SHARE, NOTIFY], packages=[*KIT, ("SwiftTerm", terminal)], plist="Info.plist", also=[shared]),
    extension(SHARE, "Share", "share", also=[shared]),
    extension(NOTIFY, "Notifications", "notifications"),
    target(TESTS, ("com.apple.product-type.bundle.ui-testing", "wrapper.cfbundle"), "UITests", f"{TESTS}.xctest", {
        "PRODUCT_NAME": TESTS,
        "PRODUCT_BUNDLE_IDENTIFIER": "$(BUCKY_BUNDLE_ID).uitests",
        "GENERATE_INFOPLIST_FILE": "YES",
        "TEST_TARGET_NAME": APP,
        # XCTestCase's own initializers belong to no actor.
        "SWIFT_DEFAULT_ACTOR_ISOLATION": "nonisolated",
    }, needs=[APP], packages=[]),
]
products = add("PBXGroup", "products", children=[uid(f"product {n}") for n in (APP, SHARE, NOTIFY, TESTS)], name="Products", sourceTree="<group>")
main = add("PBXGroup", "main group", children=[config, shared, *roots, products], sourceTree="<group>")
add(
    "PBXProject", "project", attributes={"BuildIndependentTargetsInParallel": 1, "LastSwiftUpdateCheck": 2660, "LastUpgradeCheck": 2660, "TargetAttributes": {uid(f"target {TESTS}"): {"TestTargetID": uid(f"target {APP}")}}},
    buildConfigurationList=configurations("project", True, {}), developmentRegion="en", hasScannedForEncodings=0, knownRegions=["en", "Base"],
    mainGroup=main, minimizedProjectReferenceProxies=1, packageReferences=[kit, terminal], preferredProjectObjectVersion=77, productRefGroup=products,
    projectDirPath="", projectRoot="", targets=[uid(f"target {n}") for n in (APP, SHARE, NOTIFY, TESTS)],
)


def write(value, depth):
    pad = "\t" * depth
    if isinstance(value, dict):
        rows = "".join(f"{pad}\t{quote(k)} = {write(v, depth + 1)};\n" for k, v in value.items())
        return "{\n" + rows + pad + "}"
    if isinstance(value, list):
        return "(\n" + "".join(f"{pad}\t{write(v, depth + 1)},\n" for v in value) + pad + ")"
    return quote(value)


def quote(value):
    text = str(value)
    return text if text and all(c.isalnum() or c in "_./" for c in text) and not text.startswith("//") else '"' + text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


rows = "".join(f"\t\t{key} /* {name} */ = {write(fields, 2)};\n" for key, (name, fields) in sorted(objects.items(), key=lambda o: (o[1][1]["isa"], o[1][0])))
project = f"// !$*UTF8*$!\n{{\n\tarchiveVersion = 1;\n\tclasses = {{\n\t}};\n\tobjectVersion = 77;\n\tobjects = {{\n{rows}\t}};\n\trootObject = {uid('project')};\n}}\n"
(HERE / "Bucky.xcodeproj/project.pbxproj").write_text(project)


def reference(name, product):
    return f'<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{uid(f"target {name}")}" BuildableName="{product}" BlueprintName="{name}" ReferencedContainer="container:Bucky.xcodeproj"/>'


app = reference(APP, "Bucky.app")
scheme = f"""<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="2660" version="1.7">
   <BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES">
      <BuildActionEntries>
         <BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">{app}</BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES">
      <Testables>
         <TestableReference skipped="NO">{reference(TESTS, f"{TESTS}.xctest")}</TestableReference>
      </Testables>
   </TestAction>
   <LaunchAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB" launchStyle="0" useCustomWorkingDirectory="NO" ignoresPersistentStateOnLaunch="NO" debugDocumentVersioning="YES" debugServiceExtension="internal" allowLocationSimulation="YES">
      <BuildableProductRunnable runnableDebuggingMode="0">{app}</BuildableProductRunnable>
      <EnvironmentVariables>
         <EnvironmentVariable key="BUCKY_ORIGIN" value="http://127.0.0.1:8797" isEnabled="NO"/>
         <EnvironmentVariable key="BUCKY_SESSION" value="cs_phone" isEnabled="NO"/>
      </EnvironmentVariables>
   </LaunchAction>
   <ProfileAction buildConfiguration="Release" shouldUseLaunchSchemeArgsEnv="YES" savedToolIdentifier="" useCustomWorkingDirectory="NO" debugDocumentVersioning="YES">
      <BuildableProductRunnable runnableDebuggingMode="0">{app}</BuildableProductRunnable>
   </ProfileAction>
   <AnalyzeAction buildConfiguration="Debug"/>
   <ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"/>
</Scheme>
"""
(HERE / "Bucky.xcodeproj/xcshareddata/xcschemes/Bucky.xcscheme").write_text(scheme)
