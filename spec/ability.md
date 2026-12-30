# Ability spec, format 1

The product ships one reviewed catalog. Desk and the web client use the same format 1 manifest for setup, skills, actions and cards. An installation stores the catalog id, version, enabled state and config. Only the owner can install, pause, resume or remove one. A bot can update config on an active installation. Credentials stay in Gateway. See [primitives](./primitives.md) and the [future authoring model](../backlog/agent-created-abilities.md).

Status: built, but for a card's `command` effect, the `github` `comment` operation, views kept in files, and `secret` settings, which are still to be built. Where an ability's files live on a machine, and how every harness reads them, is `home.md`.

An ability is a package a bot owner installs on one bot. It brings skills, instructions, and machine setup, like a skill bundle does, and it extends what the chat can show: its own setup steps, settings, buttons, and cards. Bucky renders all of that from the manifest. The host renders declarative views on every device.

It is written for any way of working. An owner adds repositories, folders, and projects however they like, and the bot may make new ones itself, so nothing here waits for Bucky to notice a change. Every step can run at any time, from any trigger, as often as it is asked, and decides what to do from what is on the machine now, not from what Bucky remembers.

This document is normative. `ability.schema.json` beside it checks the shape of a manifest; the rules below that a schema cannot express are checked by the package checker, which CI runs on every ability in the catalog (Checking an ability, below).

## A package

The owner installs each ability per bot. Product authors maintain its files under `abilities/<id>/` and register the manifest in `services/chat/src/catalog.ts`. The API accepts an installation reference only. No owner or bot can upload a manifest through settings.

What an ability's skills keep about one repository, such as land's `.github/land.json` or a preview's `.preview/app.json`, is theirs: it lives in that repository, and Bucky never models it. Bucky learns whether a repository is set up only from the ability's checks (below).

```
<id>/
  ability.json          the manifest (this spec)
  skills/<name>/        skills the ability brings itself, each a SKILL.md folder (optional)
  views/<name>.json     card views too long to keep inline (optional)
  scripts/              what its commands run (optional)
```

Every path in a manifest is relative to the package folder and stays inside it.

## The manifest

```json
{
  "$schema": "../ability.schema.json",
  "format": 1,
  "id": "coding",
  "version": "3.0.0",
  "name": "Coding",
  "summary": "Builds, fixes, and ships changes in your repositories.",
  "description": "Markdown for the ability's page.",
  "icon": "code",
  "requires": { "connectors": [], "host": [] },
  "config": {},
  "setup": [],
  "targets": {},
  "skills": [],
  "instructions": "",
  "commands": {},
  "actions": [],
  "cards": {}
}
```

| Field | What it is |
|---|---|
| `format` | `1`. A manifest of another format is refused, never guessed at. |
| `id` | Lowercase letters, digits, and dashes, up to 40. Unique in the catalog. Never changes. |
| `version` | Semver. Any change to what the ability installs or shows raises it; bots that have it move to the new version on their next sync. |
| `name`, `summary` | Up to 40 and 200 characters. Shown on the ability's tile and everywhere its parts are credited ("from Coding"). |
| `description` | Markdown, up to 4,000 characters, for the ability's page: what it does, in the owner's words. |
| `icon` | One name from the app's icon set. |
| `requires` | What must exist before setup can finish (below). |
| `config` | The settings the ability keeps per bot (below). |
| `setup` | The steps from installed to ready (below). |
| `targets` | What some setup steps run once per, and how to find them (Setup, below). |
| `skills` | The skills it puts on the bot, each manual or automatic (below). |
| `instructions` | Markdown added to the bot's instructions while it is installed, up to 16,000 characters. |
| `commands` | The machine commands its setup, checks, and cards may run (below). |
| `actions` | Buttons it adds to the chat (below). |
| `cards` | The cards it may show in the chat (below). |

Nothing else is allowed at the top level.

## Requires

```json
"requires": {
  "connectors": [{ "id": "github", "as": "owner", "why": "Open pull requests and follow checks and reviews on GitHub." }],
  "host": ["land"]
}
```

- `connectors` lists the services the bot needs. Each entry has an `id` (`github`, `slack`, or `google`) and a short `why`. The owner can install the ability first and connect a service from its settings later. With `as: "owner"`, the owner also signs in as themselves, so Bucky can verify access and identify their GitHub reviews. The default is `as: "bot"`.
- `host`: Bucky features the ability turns on for its bot. `land`: the bot takes land work for its repositories. A host feature exists only when Bucky implements it, so this list is closed.

## Config

The settings an ability keeps on each bot. Bucky stores them as part of the ability's install, versioned with the bot's other settings, and renders them as a form on the ability's page in bot info. Setup steps fill them; cards and commands read them.

```json
"config": {
  "channels": {
    "type": "list",
    "title": "Channels to watch",
    "description": "The bot reads these and nothing else.",
    "options": { "from": "slack.channels" },
    "min": 1
  },
  "review": {
    "type": "choice",
    "title": "What waits for you",
    "options": [
      { "value": "all", "label": "Every change" },
      { "value": "visible", "label": "Changes a visitor would see" },
      { "value": "none", "label": "Nothing, ship when checks pass" }
    ],
    "default": "visible"
  }
}
```

A field has a `type`, a `title`, and optionally `description`, `default`, and `required` (true unless a `default` is given).

| `type` | Value | Input it renders | Extra keys |
|---|---|---|---|
| `text` | string | one line | `max`, `pattern`, `placeholder` |
| `longtext` | string | a text area | `max` |
| `number` | number | a number | `min`, `max`, `step` |
| `toggle` | boolean | a switch | |
| `choice` | one option's `value` | radio buttons, or a menu past 5 options | `options` |
| `list` | array of option values, or of text when it has no `options` | checkboxes or a multi-select; a list of lines without `options` | `options`, `min`, `max` |
| `secret` | string, write-only | a password field | |

`options` is either a list of `{ value, label, description? }`, or `{ "from": "<source>" }`: a list Bucky fills at render time from a connector the ability requires. Sources: `github.repos`, `slack.channels`, `google.calendars`. A `secret` is sealed by the gateway like a model sign-in and reaches the machine only as an environment variable named in a command's `env`; no card, prompt, or log ever shows it.

## Setup

The manifest describes setup in dependency order. The settings dialog shows connections, editable preferences and required external actions. The owner can reopen it at any time. Machine preparation and repository checks stay in the background.

Every step has an `id`, a `title`, and a short `why`. It may have `when` (a condition on config), `optional: true`, and `per` (Targets, below).

| `kind` | How it works | Done when |
|---|---|---|
| `connect` | Connect opens the service. After consent and any repository selection the owner returns to the same dialog. | The bot has the connector and any required owner sign-in. |
| `form` | The inputs for the config `fields` it names, and Save. | Every required field it names has a value. |
| `command` | Bucky runs the command on the machine. | The command exits 0. |
| `agent` | When requested, Bucky runs the prompt or skill in a separate tab. | `check` exits 0. |
| `external` | When the owner needs to act outside Bucky, show the instructions and link. | `check` exits 0. |

```json
"setup": [
  { "id": "github", "kind": "connect", "connector": "github", "title": "Connect GitHub", "why": "The bot reads and changes code there." },
  { "id": "review", "kind": "form", "fields": ["review"], "title": "Choose what waits for you", "why": "Small fixes can ship on their own." },
  { "id": "gh", "kind": "command", "command": "gh-install", "undo": "gh-remove", "auto": true, "title": "Prepare GitHub tools", "why": "So the bot can read pull requests." },
  { "id": "domain", "kind": "external", "title": "Point your domain", "why": "Previews then open on your own domain.", "optional": true,
    "body": "Add a CNAME record for `preview` at your domain's DNS host.", "link": "https://dash.cloudflare.com", "check": "domain-ready" },
  { "id": "gate", "kind": "agent", "per": "repo", "skill": "land-setup", "check": "gate-ready",
    "title": "Set up shipping", "why": "Each change then ships on its own once its tests pass." }
]
```

### Targets

Some setup is about one thing among many on the machine, such as each repository. Bucky cannot know when one appears: the owner clones one in the terminal, asks the bot for a new project, or copies a folder in. So an ability declares how to find them, and Bucky looks whenever it is asked.

```json
"targets": {
  "repo": { "title": "Repositories", "find": "find-repos" }
}
```

- `find` names a command that prints the targets on the machine now, as a JSON array of `{ "id": "<id>", "label": "<what the owner reads>" }`. For a repository, `id` is its folder. It must be fast and change nothing.
- A step with `per: "<target>"` runs once per target, with the target's `id` as the parameter of that name (`{repo}`) in its command, check, undo, and prompt, and as the input of its skill. The setup report records one row per target.
- A target's steps run in order, for that target alone. Nothing done for another target runs again. A target that is gone from `find`'s output is dropped from the report; its undo does not run, because what it changed went with it.
- The ability works for each target whose non-optional steps are done, while others are not: the instructions say what to do in one that is not set up yet (below).

Bucky discovers targets on the machine and records their state in the setup report.

| Trigger | What happens |
|---|---|
| The owner | Ask the bot to prepare a specific repository. |
| The bot | The `bucky` MCP tool `setup` takes `{ ability, target? }`. It runs `find` and the pending steps for that target or all targets. |
| Bucky | Refreshes the report on sync and when a bot reconnects with a report at least an hour old. Only steps marked `auto: true` run automatically. |

A step that changes a target the owner may care about (a commit to their repository, a new workflow) leaves `auto` off, so it runs only when the owner or the bot asks. A step that only reads, or only prepares the machine, may set it.

```json
{ "id": "gate", "kind": "agent", "per": "repo", "skill": "land-setup", "check": "gate-ready",
  "title": "Set up shipping", "why": "Each change then ships on its own once its tests pass." }
```

### Rules

- Steps run in order. A step starts once every step before it is done or skipped; an `optional` step the owner skips stays skipped until they start it.
- `command`, `check`, and `undo` name entries of `commands`. A `command` step's `undo` runs, in reverse step order, when the ability is removed. Every command a step runs must be safe to run again.
- A failed step records its error in the report. Required steps block later ones until they succeed.
- The ability is ready when every non-optional step without `per` is done. Until then its actions are disabled and its manual skills are not offered. Steps with `per` never hold the ability back: they decide only which targets it works in.
- Opening the settings dialog uses the latest report. The next sync, stale report refresh or `setup` request checks targets again.

## Skills

A package can keep internal guides in its own directory. Only entries in the manifest's `skills` array are exported. Box links the installed package at `~/.agents/abilities/<id>/package` and writes the effective nonsecret settings to `config.json` beside it. These paths are available to every harness. They are removed on pause or removal. The bot's home still shares a filesystem.

```json
"skills": [
  { "use": "feature", "invoke": "manual", "label": "Build a feature", "hint": "Something new, planned and built end to end", "ask": "What should it do?" },
  { "use": "quick-feature", "invoke": "manual", "label": "Quick change", "hint": "A small edit, done fast" },
  { "use": "bug-fix", "invoke": "manual", "label": "Fix a bug", "ask": "What goes wrong?" },
  { "use": "land", "invoke": "auto" },
  { "use": "./skills/review-inbox", "invoke": "manual", "label": "Review your inbox" }
]
```

- `use` names a skill of the library (`feature`), a whole library bundle (`eng`), or a folder of this package (`./skills/<name>`). A bundle puts every skill in it; a later entry for one of its skills overrides that skill's `invoke`. The bot's machine resolves the list against the library it holds, so the Desk never needs to know what a bundle contains. A package's own skill is manual for now, because skit places only the library's.
- `invoke: "manual"` gives the owner a command. Library skills run from `~/.agents/manual/<name>/`. Package skills run from `~/.agents/abilities/<id>/package/skills/<name>/`, so references to private siblings resolve within the package. Box points the harness to the selected `SKILL.md` when the owner types the command.
- `invoke: "auto"` puts a library skill with the bot's other skills. Without `invoke`, a library skill with `disable-model-invocation: true` is manual and any other is automatic.
- A manual entry with a `label` appears in the composer's `/` menu. Keep the label short. The menu uses `hint` when supplied, and actions can use `ask` to request input. The owner can search for a command by ability name.
- A manual entry with `unattended: true` hands the work of the owner's message over to the bot. It counts anywhere in the message, next to another command as well, and `/<name> off` takes it back. The Desk marks the turn and those that carry it on, `ask_user` tells the bot to decide itself, and the ability finishes without the owner. The Desk offers the entry, and puts it in the bot's settings, only when the machine's box knows such turns.
- Bot info credits library skills to the ability. Package commands stay out of the standalone Skills list. An owner's skill of the same name takes precedence.

## Commands

The only programs an ability runs. Setup steps, checks, and card buttons name them by id; nothing runs a command line that is not declared here.

```json
"commands": {
  "gh-install": { "run": ["python3", "scripts/gh.py", "install"] },
  "find-repos": { "run": ["python3", "scripts/find_repos.py"] },
  "gate-ready": { "run": ["python3", "scripts/gate_ready.py", "{repo}"], "params": { "repo": { "type": "text" } } },
  "rerun-preview": { "run": ["python3", "scripts/preview.py", "rerun", "{pr}"], "params": { "pr": { "type": "number" } }, "timeout_s": 300 }
}
```

- `run` is an argv list, run from the package folder on the bot's machine without a shell. A word that is exactly `{name}` is replaced by that parameter as one word; a word cannot hold a parameter inside other text.
- `params` declares each parameter with a config field type (`text`, `number`, `toggle`, `choice`, `list`); a call with a missing or ill-typed parameter is refused before anything runs.
- `env` maps environment variable names to config fields, the only way a `secret` reaches the machine.
- `timeout_s` defaults to 120 and may be at most 1,800. A command's output is kept up to its last 4,000 characters.

## Actions

Buttons the ability adds to the chat. `where` places them: `composer` (the chips above the message box), `menu` (the bot's menu). Each one does one effect (below).

```json
"actions": [
  { "id": "feature", "label": "Build a feature", "where": ["composer"], "do": { "skill": "feature" } },
  { "id": "review", "label": "What needs my review?", "where": ["composer", "menu"],
    "do": { "send": "List the changes waiting for my review, one line each: what it changes and why it waits." } }
]
```

An action may have `when`, which hides it unless the condition on config holds.

## Effects

What a button does, in an action, a card, or a setup step. Exactly one key:

| Effect | What happens |
|---|---|
| `{ "send": "<text>" }` | Sends the text as the owner's message in the current tab. |
| `{ "compose": "<text>" }` | Puts the text in the composer for the owner to finish and send. |
| `{ "skill": "<name>", "input": "<text>"? }` | Starts a manual skill of this ability: asks its `ask` unless `input` is given, then sends `/<name> <input>`. |
| `{ "command": "<id>", ...params }` | Runs one of the ability's commands on the bot's machine, with its parameters beside `command`. On a card, its result is written to the card's state (below). |
| `{ "open": "<url>" }` | Opens an `https` link. |
| `{ "resolve": "<outcome>", "note": "<text>"? }` | Closes the card with that outcome. See Closing a card for delivery. |
| `{ "undo": <version> }` | Takes back one change to the bot's settings. Only Bucky's own ability (below) may use it. |

Text in an effect may contain `{path}` placeholders, filled from the card's state when it runs, such as `{data.number}` or `{config.review}`.

## Cards

Cards are how an ability shows something in the chat: a change ready to ship, a report, a choice. An ability declares each kind of card it can show: the data the card takes, and a view that renders it.

```json
"cards": {
  "change-ready": {
    "title": "A change is ready",
    "data": {
      "repo": { "type": "text" },
      "number": { "type": "number" },
      "title": { "type": "text" },
      "preview": { "type": "text", "required": false },
      "shots": { "type": "list", "required": false }
    },
    "outcomes": ["changes-asked", "closed"],
    "view": "views/change-ready.json"
  }
}
```

- `data` declares the fields a card of this kind is shown with, in config field types. Bucky checks the data against it before the card is shown, and refuses a card that does not match.
- `outcomes` are the ways the card can close. A `resolve` effect names one of them.
- `view` is a view (below), inline or a path under `views/`.

### Showing a card

- **The bot**: the `bucky` MCP server, which every harness the bot runs on gets, has the `show_card` tool, `{ ability, card, data }`, answers with the card's id; `update_card` with `{ card, data?, outcome? }` replaces the fields it gives while the card is open, and closes it with one of its outcomes. The tools only offer the cards of abilities the bot has.
- **Bucky**: a pull request land holds for the owner shows as Coding's `change-ready` on its own, and closes when it merges, closes, or parks.

A card belongs to the tab it was shown in, appears on every device, and sends the owner a notification, unless it is a pull request that merges on its own.

### Closing a card

A `resolve` effect closes the card with an outcome. Dismissing a built-in question clears it from the owner's Inbox and Needs you on every device without sending the bot a message. For other outcomes, a session still waiting on the card sees the decision at once, and an idle one gets a turn that says "<card title>: <outcome>" with the card's id and `note`. A card left open stays open; the bot can close it with `update_card` and `{ "card": "<id>", "outcome": "..." }`.

## Views

A view is a [json-render](https://github.com/vercel-labs/json-render) spec: a flat map of elements, each with a `type` from Bucky's component catalog, its `props`, and its `children`. The app renders it with `@json-render/react`; the same spec can render for Slack through `@json-render/chat`.

```json
{
  "root": "pr",
  "elements": {
    "pr": {
      "type": "PullRequest",
      "props": {
        "title": { "$state": "/data/title" },
        "repo": { "$state": "/data/repo" },
        "number": { "$state": "/data/number" },
        "preview": { "$state": "/data/preview" },
        "open": { "$state": "/card/open" }
      }
    }
  }
}
```

The `PullRequest` component links to the repository and PR number on GitHub. Optional `additions` and `deletions` show line counts. An open card may also link to a preview. Reviewers approve changes on GitHub.

The state a view reads:

| Path | What |
|---|---|
| `/data` | The card's data. |
| `/config` | The ability's config on this bot, without secrets. |
| `/card` | `{ id, open, outcome, screenClosed, chromeHere, offline }`. `screenClosed` says that this device does not show the bot's screen. `chromeHere` says that the bot has a Chrome of its own on this device, which only the Mac app offers. It is null until the app has said so. |
| `/result/<command>` | The last result of that command run from this card: `{ ok, output, at }`. |
| `/ui` | Scratch state the view's own inputs write with `$bindState`; it is kept per card. |

A view uses json-render's `$state`, `$item`, `$index`, `$bindState`, `repeat`, and `visible` conditions. Its events call these actions, one per effect: `bucky.send`, `bucky.compose`, `bucky.skill`, `bucky.command`, `bucky.open`, `bucky.resolve`, `bucky.undo`, with the effect's keys as `params`. `bucky.screen` takes none and opens the bot's screen beside the chat. `bucky.chrome` takes none and brings the bot's Chrome on this Mac to the front. `bucky.automation` takes the `key` of an automation and opens it over the chat. json-render resolves each param's top level (`$state`, `$item`) when the event fires, so every value an effect reads is a top-level param. `bucky.send` takes a list as well as text, and sends its items joined by commas. json-render's `confirm` on a binding asks before it runs.

### The component catalog

Only these types render. Their props are the whole vocabulary; Bucky's styles decide how they look, so every ability's cards look like the rest of the app.

| Type | Props | Children |
|---|---|---|
| `Stack` | `gap?: "s" \| "m" \| "l"` | yes |
| `Row` | `gap?`, `align?: "start" \| "end" \| "between"` | yes |
| `Heading` | `text` | |
| `Text` | `text`, `tone?: "normal" \| "muted" \| "warn" \| "good"` | |
| `Markdown` | `text` (no raw HTML, no images) | |
| `Badge` | `text`, `tone?` | |
| `Facts` | `items: { label, value }[]` | |
| `List` | `items: string[]`, `ordered?` | |
| `Image` | `src` (an `https` URL or an attachment id), `alt` | |
| `Gallery` | `images: (string \| { src, alt })[]` | |
| `Progress` | `value` (0 to 1), `label?` | |
| `Divider` | | |
| `Link` | `label`, `href` (`https`) | |
| `Button` | `label`, `tone?: "primary" \| "normal" \| "danger"`, `disabled?` | |
| `TextInput` | `label`, `value` (`$bindState` into `/ui`), `placeholder?`, `multiline?` | |
| `Select` | `label`, `value`, `options: { value, label }[]` | |
| `Toggle` | `label`, `value` | |
| `Choices` | `options: string[]`, `multi?`, `value` (`$bindState`) | |

`Choices` lets the owner pick one option, or several and then Send: it writes the pick to `value` and emits `choose`, so a binding like `{ "choose": { "action": "bucky.send", "params": { "send": { "$state": "/ui/answer" } } } }` sends it.

Buttons and inputs are disabled while the app is offline, while the card is closed, and on any device that is not the owner's.

## Bucky's own cards

Every card in the chat is an ability's card. What Bucky shows on its own comes from a built-in ability, `bucky`, which every bot has and no owner can remove. It brings no skills or setup, only these cards, written in this format:

| Card | Data | What it shows |
|---|---|---|
| `question` | `question`, `context` (longtext), `options` (list), `multi`, `screen`, `chrome` (toggles) | a question: its options as a lettered list with a field for any other answer, which it `send`s. The X dismisses just this question without sending anything or resuming the bot. With `screen` or `chrome` it asks for something only the owner can do, and has a button that opens the bot's screen or its Chrome on this Mac |
| `connect` | `id`, `title`, `reason` | a request for a connection. The owner signs in or saves the key on the card, and the bot carries on by itself. The key goes straight to the gateway's vault, and the card names the host from the request the Desk keeps |
| `approval` | `title`, `detail` (longtext), `machine`, `url` | a paid call or run budget that waits. Its button opens the gateway's own approve page, where the owner decides |
| `automation` | `key`, `title`, `on` (`schedule`, `once` or `event`), `when`, `at` (number), `timezone`, `paused` (toggle) | an automation the bot set up or changed in that turn, once per turn. The Desk keeps every card of an automation up to date with what it is now, and closes it as Removed, Done or Time is up once it is gone. The card opens the automation over the chat |
| `change` | `title`, `detail`, `version` (number), `pending` (legacy toggle) | Legacy cards stay in storage for compatibility. Chat hides them. Changes apply directly and the owner can undo them in Bot info > Activity. |

The first four draw themselves with a component of their own, `Question`, `Connect`, `Approval` and `Automation`, which only this ability uses. The pull request review card is Coding's `change-ready`.

## Conditions

`when` on setup steps and actions, and `visible` in views, take json-render's visibility conditions: `{ "$state": "/config/review", "eq": "all" }`, with `not`, `neq`, `gt`, `gte`, `lt`, `lte`, and lists for "all of". Outside a view the state is `{ config }`.

## What Bucky renders from a manifest

| Where | From |
|---|---|
| New bot and bot info: the ability's tile and page | `name`, `summary`, `description`, `icon`, `requires.connectors` |
| The settings dialog and setup report | `setup`, `requires` |
| The ability's settings form | `config` |
| Bot info, Skills: "from <name>" | `skills` |
| Bot info, Connectors: "needed by <name>" | `requires.connectors` |
| The composer's `/` menu and chips | manual `skills`, `actions` with `where: ["composer"]` |
| The bot's menu | `actions` with `where: ["menu"]` |
| Cards in the chat | `cards`, shown through `show_card` |

## Limits

A manifest, with its views, is at most 256 KB. At most 20 setup steps, 40 config fields, 40 commands, 12 actions, and 20 kinds of card. A view has at most 200 elements. A card's data is at most 32 KB.

## Checking an ability

`node services/chat/scripts/check-ability.ts abilities/<id>` (after `npm ci` in `services/chat`) checks a package; the chat service's `npm test`, which CI runs, checks every package in `abilities/`. It validates the manifest against `ability.schema.json`, then checks what a schema cannot:

- every command, check, undo, field, skill, card, target, and outcome a manifest names exists, and a command a `per` step runs declares that target's parameter;
- every `use` resolves to a library skill or bundle, or to a folder of the package with a SKILL.md;
- every view's children exist, every `$state` path starts at a state root above, and every `resolve` names its card's outcome;
- every `{name}` in a command's `run` is a declared parameter and a whole word, and every `{path}` in an effect's text is under `data`, `config`, or `card`;
- every script a command runs, and every view file, is in the package.

The Desk runs the same checks, less the ones that read files, when it loads the catalog, and refuses to start with a package that fails.

It prints one line per problem, naming the field and the fix, and exits 1 when there is any.

## Writing one, for an agent

1. Start from what the owner should be able to do, and name the ability after that, not after its parts.
2. List the connectors it needs, and the settings the owner chooses. Every setting is a config field; never ask for one in a prompt.
3. Write setup so Bucky does everything it can: a `command` or `agent` step wherever a machine or the bot can do it, an `external` step only for what the owner alone can do. Make every step and check safe to run again at any time, judge done-ness only from what is on the machine or the service now, and assume nothing about how or when a repository or project arrived: whatever works per repository is a `per` step, found by `find`.
4. Say in the instructions what the bot does in a target that is not set up yet: call `setup`, or work without what setup brings and tell the owner.
5. Mark a skill `manual` when running it unasked would cost the owner time or surprise them, such as a long build for a one-word change; `auto` when the agent should reach for it whenever it fits.
6. Give a card only to what the owner acts on or should see at a glance. Everything else is a chat message.
7. Run the check above until it prints nothing.

## Coding example

[Coding](../abilities/coding/ability.json) is an opt-in example. Its public guides are available through the slash menu. Setup and blast-radius stay inside the package as supporting guides.

The [Coding dialog](../abilities/coding/README.md) checks writable GitHub repositories on open. Only **Enable** authorizes changing a repository. Gateway prepares the review workflows, ruleset and merge settings. A protected branch gets a setup PR first. The publisher resolves preview commands at publish time, so a committed preview configuration is optional.
