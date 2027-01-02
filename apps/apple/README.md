# Bucky for iPhone, iPad and Mac

One SwiftUI app for iOS 26 and macOS 26. What it does and how it differs from the web is in
[spec/apple-apps.md](../../spec/apple-apps.md).

| Folder | What is in it |
| --- | --- |
| `Bucky/` | The app: its windows, pages and menus |
| `BuckyKit/` | A Swift package without views: the wire, the store of chats, sending, Markdown, the bot's screen, lending. Its tests are here |
| `Share/`, `Notifications/` | The extensions for the share sheet and for notices |
| `Shared/` | What the app and its extensions draw alike |
| `Config/` | Build settings and entitlements |
| `dev/` | A whole Bucky on this machine for the app to talk to |
| `UITests/` | What a person does on an iPhone, against `dev/` |

`Bucky.xcodeproj` is written by `python3 scripts/project.py`. Its folders are synchronized, so a new source file needs
nothing. Run the script after a change of targets, settings or packages, and never edit the project by hand.

## Run it

Xcode 26, tried with 26.6. SwiftTerm, which draws the terminal, compiles Metal shaders and comes with a build plugin:

- Get Apple's Metal Toolchain once: `xcodebuild -downloadComponent MetalToolchain`.
- Xcode asks once about the plugin: choose Trust & Enable. `xcodebuild` needs `-skipPackagePluginValidation`.

Without a team the app runs in the simulator and on this Mac. The Mac build then goes by the name
`com.hirebucky.app.dev`, so it takes nothing from a released app. It has no notices, and other apps cannot share to it.

The app talks to production. For a Bucky on this machine, run `npm ci` in `services/chat`, then:

```
node apps/apple/dev/server.mjs
```

In Xcode, open the scheme's Run > Arguments and turn on its two environment variables. `BUCKY_ORIGIN` is the server and
`BUCKY_SESSION` signs in without a browser. The bots there answer by script: write `location`, `photo`, `ask`, `screen`,
`google` or `approve` to one and it asks for that. All its words are in `dev/bot.mjs`. `--web 5197` also serves the web
client, for the pages the app opens in a browser.

## Test it

```
cd apps/apple/BuckyKit && swift test                                    # the rules
cd apps/apple/BuckyKit && BUCKY_ORIGIN=http://127.0.0.1:8797 swift test # also against the dev server
cd apps/apple && xcodebuild test -project Bucky.xcodeproj -scheme Bucky -skipPackagePluginValidation \
  -destination "platform=iOS Simulator,name=iPhone 17 Pro"              # taps, against the dev server
```

- `testPutsTheKeyboardAway` needs the keyboard on the screen: turn off I/O > Keyboard > Connect Hardware Keyboard in the
  Simulator.
- What the web decides, such as how a reply splits into messages, is a fixture that the web's own code wrote.
  `node apps/apple/scripts/fixtures.mjs` writes them again after such a rule changes.
- The app leaves out what it cannot read, so a wrong type hides itself. `ReadingTests` reads a whole account and fails on
  anything left out. It only reads. Before a release, run it against an account in use: `BUCKY_ORIGIN` names the server and
  `BUCKY_SESSION` the session.

To test notification replies, enable notifications and leave the chat. Touch and hold a report, enter a reply, then
check that the original chat received it once. Answer a question on another device before choosing an option on the
old notification. The old choice must leave the current question untouched.
Use a physical device for lock screen authentication, dictation and remote APNs delivery.

## Release it

The iPhone and iPad app goes out with the web, see [services/README.md](../../services/README.md#release). The Mac app
goes out from a Mac:

```
python3 apps/apple/scripts/release.py testflight      # iPhone, iPad and Mac
python3 apps/apple/scripts/release.py testflight mac  # one of them
python3 apps/apple/scripts/release.py check ios       # build and sign it, and upload nothing
```

It gives the build a new number, signs it and uploads it. TestFlight then updates the app by itself for everyone who left
Automatic Updates on. A build stops working 90 days after its upload, so send a new one before that.

Once, before the first release:

1. In App Store Connect, open Users and Access > Integrations and make a team key with the Admin role. Put its
   `AuthKey_<ID>.p8` in `~/.appstoreconnect/private_keys/`. The key signs too, so Xcode needs no account.
2. Copy `Config/Local.xcconfig.example` to `Config/Local.xcconfig`, and write the team's ID and the key's issuer ID.
   Git ignores the copy.
3. At developer.apple.com > Identifiers, register `com.hirebucky.app`, `com.hirebucky.app.share` and
   `com.hirebucky.app.notifications`, and the App Group `group.com.hirebucky.app`. Give each of the three the group, and
   the first one Push Notifications and Communication Notifications. A key may not touch App Groups, so without this the
   upload fails with "Authentication failed".
4. Register the Mac that builds as a device of the team. An iPhone needs no registration.
5. In App Store Connect, make the app: iOS and macOS, bundle ID `com.hirebucky.app`. It goes by HireBucky there, because
   the name Bucky was taken.
6. In its TestFlight tab, make an internal group with automatic distribution. Its testers are users of the App Store
   Connect account, 100 at most, and their builds wait for no review.
7. Notices need the three `APNS_` secrets of the chat Worker, see [services/README.md](../../services/README.md).

`release.py dmg` makes a Mac app without Apple's signature. macOS opens it only after Open Anyway in System Settings. It
has no notices, takes nothing from the share menu and does not update itself, and the signed app does not take over its
sign-in.
