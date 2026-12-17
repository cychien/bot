# Ability spec, format 1

Status: proposed. Nothing below is implemented yet: the catalog still reads the older `abilities/coding/ability.json`, and `show_card`, the setup screen, and `skit ability check` are still to be built. Where an ability's files live on a machine, and how every harness reads them, is `home.md`.

An ability is a package a bot owner installs on one bot. It brings skills, instructions, and machine setup, like a skill bundle does, and it extends what the chat can show: its own setup steps, settings, buttons, and cards. Bucky renders all of that from the manifest. An ability ships no UI code, so an agent can write one, and the owner's app draws it the same way on every device.

This document is normative. `ability.schema.json` beside it checks the shape of a manifest; the rules below that a schema cannot express are checked by `skit ability check <folder>`, which CI runs on every ability in the catalog.

## A package

An ability is a folder. It can live in three places, the same as a skill (`home.md`): in Bucky's catalog, in the owner's account (every bot can install it) or one bot's settings, or in a repository at `.agents/abilities/<id>/` (offered to every bot that has the repository). Bucky checks it the same way wherever it comes from.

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
| `skills` | The skills it puts on the bot, each manual or automatic (below). |
| `instructions` | Markdown added to the bot's instructions while it is installed, up to 16,000 characters. |
| `commands` | The machine commands its setup, checks, and cards may run (below). |
| `actions` | Buttons it adds to the chat (below). |
| `cards` | The cards it may show in the chat (below). |

Nothing else is allowed at the top level.

## Requires

```json
"requires": {
  "connectors": [{ "id": "github", "as": "owner", "why": "To read your repositories, open pull requests, and approve them when you say so." }],
  "host": ["land"]
}
```

- `connectors`: each one the bot needs, with `why` in one sentence the owner reads on the setup screen. `id` is one of the connectors Bucky offers (`github`, `slack`, `google`). `as: "owner"` also asks the owner to sign in to that service as themselves, so a `connector` effect (below) acts as them: a GitHub approval the owner clicks is then a real review by the owner. `as: "bot"`, the default, is the connector alone. Setup shows a Connect step for each one missing (below); the ability is not ready until every one is there.
- `host`: Bucky features the ability turns on for its bot. `land`: the bot takes land work for its repositories. A host feature exists only when Bucky implements it, so this list is closed.

## Config

The settings an ability keeps on each bot. Bucky stores them as part of the ability's install, versioned with the bot's other settings, and renders them as a form on the ability's page in bot info. Setup steps fill them; cards and commands read them.

```json
"config": {
  "repos": {
    "type": "list",
    "title": "Repositories",
    "description": "Where the bot may change code.",
    "options": { "from": "github.repos" },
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

`options` is either a list of `{ value, label, description? }`, or `{ "from": "<source>" }`: a list Bucky fills at render time from a connector the ability requires. Sources: `github.repos`, `slack.channels`, `google.calendars`.

`bound: "bot.repos"` on a `list` field makes it the bot's own list of repositories rather than a copy: it shows that list, editing it edits the bot's, and a repository added anywhere (in bot info, in this form, or by the bot through its `bucky` tools when the owner asks in chat) is a new value of the field. It is how an ability that works per repository follows the repositories the bot has. A `secret` is sealed by the gateway like a model sign-in and reaches the machine only as an environment variable named in a command's `env`; no card, prompt, or log ever shows it.

## Setup

An ordered checklist from installed to ready. The app renders it as the ability's setup screen, one row per step with its state. Setup is never finished once and forgotten: Bucky keeps the bot's machine matching the steps, so a step that stops being done (a connector removed, a check failing) shows again, and a value added to a list later (a repository the owner adds a month on) gets its own run of the steps that work per value. Bucky runs every step it can on its own and stops only where the owner must act.

Every step has an `id`, a `title`, and a `why` (one plain sentence the owner reads), and may have `when` (a condition on config, below), `optional: true`, and `each` (below). A step is one of these kinds:

| `kind` | What the owner sees | Done when |
|---|---|---|
| `connect` | A Connect button for `connector`. | The bot has that connector. |
| `form` | The inputs for the config `fields` it names, and Save. | Every required field it names has a value. |
| `command` | A progress row. Bucky runs `command` on the machine by itself. | The command exits 0. |
| `agent` | A progress row with a link to the bot's tab doing it. Bucky opens a setup tab and sends `prompt`, or runs `skill`. | `check` exits 0. |
| `external` | `body` (Markdown) and a button to `link`, then Check again. For what only the owner can do outside Bucky, such as installing a GitHub App. | `check` exits 0. |

```json
"setup": [
  { "id": "github", "kind": "connect", "connector": "github", "title": "Connect GitHub", "why": "The bot reads and changes code there." },
  { "id": "repos", "kind": "form", "fields": ["repos", "review"], "title": "Choose repositories", "why": "The bot only touches the ones you pick." },
  { "id": "gh", "kind": "command", "command": "gh-install", "undo": "gh-remove", "title": "Prepare GitHub tools", "why": "So the bot can read pull requests." },
  { "id": "app", "kind": "external", "title": "Install the Bucky GitHub App", "why": "It merges changes once checks pass.",
    "body": "Install it on the repositories you chose.", "link": "https://github.com/apps/bucky/installations/new", "check": "app-installed" },
  { "id": "previews", "kind": "agent", "skill": "make-preview", "optional": true, "check": "previews-ready",
    "title": "Set up previews", "why": "So you can see a change before it ships." }
]
```

### Steps per value

A `command`, `agent`, or `external` step with `each: "<list field>"` runs once per value of that field, with the value as a parameter of the singular name (`repos` gives `{repo}`), in its command, its check, its undo, and its prompt, and as the input of its skill. The setup screen shows one row per value under the step.

- A value added later runs every `each` step of that field, in order, for that value alone. Nothing already done runs again.
- A value removed runs the `undo` of its `each` steps, in reverse order.
- The ability is ready for a value once every non-optional step is done for it, and works for the values that are ready while the others set up. A repository still setting up says so in the chat if the owner asks for work in it.

```json
{ "id": "gate", "kind": "agent", "each": "repos", "skill": "land-setup", "check": "gate-ready",
  "title": "Set up shipping", "why": "Each change then ships on its own once its tests pass." }
```

### Rules

- Steps run in order. A step starts once every step before it is done or skipped; an `optional` step the owner skips stays skipped until they start it.
- `command`, `check`, and `undo` name entries of `commands`. A `command` step's `undo` runs, in reverse step order, when the ability is removed. Every command a step runs must be safe to run again.
- A failed step shows the last lines of its output and a Retry button. Nothing after it starts.
- The ability is ready when every non-optional step without `each` is done. Until then its actions are disabled and its manual skills are not offered.
- Bucky checks every done step again when the bot wakes after a day or more, when the owner opens the setup screen, and when a command or a card reports a failure that names the step's check. A check that now fails turns its step back to not done.

## Skills

```json
"skills": [
  { "use": "feature", "invoke": "manual", "label": "Build a feature", "hint": "Something new, planned and built end to end", "ask": "What should it do?" },
  { "use": "quick-feature", "invoke": "manual", "label": "Quick change", "hint": "A small edit, done fast" },
  { "use": "bug-fix", "invoke": "manual", "label": "Fix a bug", "ask": "What goes wrong?" },
  { "use": "land", "invoke": "auto" },
  { "use": "./skills/review-inbox", "invoke": "auto" }
]
```

- `use` names a skill of the library (`feature`), a whole library bundle (`eng`), or a folder of this package (`./skills/<name>`). A bundle puts every skill in it; a later entry for one of its skills overrides that skill's `invoke`.
- `invoke: "manual"` means only the owner starts it. Bucky puts it where no harness looks for skills (`~/.agents/manual/<name>/`, `home.md`), so no agent on any harness picks it on its own, and offers it in the composer's `/` menu and as an action. When the owner starts it, Bucky sends "Follow the skill in `~/.agents/manual/<name>/SKILL.md` for this: <input>", which every harness can do. `invoke: "auto"` puts it with the bot's other skills, where the agent reaches for it whenever it fits. When `invoke` is left out, a library skill whose frontmatter says `disable-model-invocation: true` is manual and any other is auto.
- `label`, `hint`, and `ask` are for manual skills: the name in the `/` menu, one line under it, and the question the composer asks before it sends (`/feature <answer>`). Without `ask` it sends at once.
- Bot info lists each installed skill with "from <ability name>". The owner cannot edit or remove it there; they can copy it into a skill of their own, which then wins over the ability's.

## Commands

The only programs an ability runs. Setup steps, checks, and card buttons name them by id; nothing runs a command line that is not declared here.

```json
"commands": {
  "gh-install": { "run": ["python3", "scripts/gh.py", "install"] },
  "app-installed": { "run": ["python3", "scripts/land_ready.py", "{repo}"], "params": { "repo": { "type": "text" } }, "each": "repos" },
  "rerun-preview": { "run": ["python3", "scripts/preview.py", "rerun", "{pr}"], "params": { "pr": { "type": "number" } }, "timeout_s": 300 }
}
```

- `run` is an argv list, run from the package folder on the bot's machine without a shell. A word that is exactly `{name}` is replaced by that parameter as one word; a word cannot hold a parameter inside other text.
- `params` declares each parameter with a config field type (`text`, `number`, `toggle`, `choice`, `list`); a call with a missing or ill-typed parameter is refused before anything runs.
- `each: "<config field>"`: run once per value of that list field, with the value as the parameter of the same singular name (`repos` gives `{repo}`). It succeeds only if every run does. A step with its own `each` passes one value at a time instead, so its commands leave `each` out.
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
| `{ "command": "<id>", "params": { } }` | Runs one of the ability's commands on the bot's machine. On a card, its result is written to the card's state (below). |
| `{ "open": "<url>" }` | Opens an `https` link. |
| `{ "connector": "<id>", "op": "<operation>", "params": { } }` | Does something as the owner through a connector, from the owner's own click only: `github.approve` (approve a pull request), `github.comment`. The bot can never do these, because they are the owner's acts. |
| `{ "resolve": "<outcome>", "note": "<text>"? }` | Closes the card it is on with that outcome, and tells the bot (below). |
| `{ "undo": "<version id>" }` | Takes back one change to the bot's settings. Only Bucky's own ability (below) may use it. |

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
      "summary": { "type": "longtext" },
      "preview": { "type": "text", "required": false },
      "shots": { "type": "list", "required": false }
    },
    "outcomes": ["shipped", "changes-asked", "closed"],
    "view": "views/change-ready.json"
  }
}
```

- `data` declares the fields a card of this kind is shown with, in config field types. Bucky checks the data against it before the card is shown, and refuses a card that does not match.
- `outcomes` are the ways the card can close. A `resolve` effect names one of them.
- `view` is a view (below), inline or a path under `views/`.

### Showing a card

- **The bot**: the `bucky` MCP server, which every harness the bot runs on gets, has the `show_card` tool, `{ ability, card, data }`, answers with the card's id; `update_card` with `{ id, data }` replaces its data while it is open. The tools only offer the cards of abilities the bot has.
- **A command**: `bucky card show <ability> <card> --data <json>` and `bucky card update <id> --data <json>` on the machine, for scripts that report on their own, such as land when a pull request is held.

A card belongs to the tab it was shown in, appears on every device, and sends the owner a notification when it is the first open card of that bot.

### Closing a card

A `resolve` effect, or a `connector` effect that succeeds, closes the card with an outcome. Bucky then tells the bot, like any decision: a session still waiting on the card sees the outcome at once, and an idle one gets a turn that says "<card title>: <outcome>" with the card's id and `note`. A card left open stays open; the bot can close it with `update_card` and `{ "outcome": "..." }`.

## Views

A view is a [json-render](https://github.com/vercel-labs/json-render) spec: a flat map of elements, each with a `type` from Bucky's component catalog, its `props`, and its `children`. The app renders it with `@json-render/react`; the same spec can render for Slack through `@json-render/chat`.

```json
{
  "root": "card",
  "elements": {
    "card": { "type": "Stack", "props": {}, "children": ["summary", "shots", "buttons"] },
    "summary": { "type": "Markdown", "props": { "text": { "$state": "/data/summary" } } },
    "shots": { "type": "Gallery", "props": { "images": { "$state": "/data/shots" } }, "visible": { "$state": "/data/shots" } },
    "buttons": { "type": "Row", "props": {}, "children": ["ship", "change", "look"], "visible": { "$state": "/card/open" } },
    "ship": { "type": "Button", "props": { "label": "Ship it", "tone": "primary" },
      "on": { "press": { "action": "bucky.connector", "params": { "connector": "github", "op": "approve", "params": { "repo": { "$state": "/data/repo" }, "number": { "$state": "/data/number" } } } } } },
    "change": { "type": "Button", "props": { "label": "I want changes" },
      "on": { "press": { "action": "bucky.compose", "params": { "compose": "On {data.repo}#{data.number}: " } } } },
    "look": { "type": "Link", "props": { "label": "Open the preview", "href": { "$state": "/data/preview" } }, "visible": { "$state": "/data/preview" } }
  }
}
```

The state a view reads:

| Path | What |
|---|---|
| `/data` | The card's data. |
| `/config` | The ability's config on this bot, without secrets. |
| `/card` | `{ id, open, outcome, shownAt }`. |
| `/result/<command>` | The last result of that command run from this card: `{ ok, output, at }`. |
| `/ui` | Scratch state the view's own inputs write with `$bindState`; it is kept per card. |

A view uses json-render's `$state`, `$item`, `$index`, `$bindState`, `repeat`, and `visible` conditions. Its events call these actions, one per effect: `bucky.send`, `bucky.compose`, `bucky.skill`, `bucky.command`, `bucky.open`, `bucky.connector`, `bucky.resolve`, `bucky.undo`, with the effect's keys as `params`. json-render's `confirm` on a binding asks before it runs.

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

Buttons and inputs are disabled while the app is offline, while the card is closed, and on any device that is not the owner's.

## Bucky's own cards

Every card in the chat is an ability's card. What Bucky shows on its own comes from a built-in ability, `bucky`, which every bot has and no owner can remove. It brings no skills or setup, only these cards, written in this format:

| Card | Data | Replaces |
|---|---|---|
| `question` | `question`, `options` (list), `multi` (toggle) | the question card: each option a button that `send`s it, and a text box for any other answer |
| `change` | `summary`, `version` (number) | the card for a change the bot made to its own settings, with Undo (`undo`) while it can still be taken back |

The pull request review card becomes Coding's `change-ready`. Paid calls and run budgets have no card: the gateway's own approve page, reached from its notification, is where the owner decides them.

## Conditions

`when` on setup steps and actions, and `visible` in views, take json-render's visibility conditions: `{ "$state": "/config/review", "eq": "all" }`, with `not`, `neq`, `gt`, `gte`, `lt`, `lte`, and lists for "all of". Outside a view the state is `{ config }`.

## What Bucky renders from a manifest

| Where | From |
|---|---|
| New bot and bot info: the ability's tile and page | `name`, `summary`, `description`, `icon`, `requires.connectors` |
| The setup screen and its progress | `setup`, `requires` |
| The ability's settings form | `config` |
| Bot info, Skills: "from <name>" | `skills` |
| Bot info, Connectors: "needed by <name>" | `requires.connectors` |
| The composer's `/` menu and chips | manual `skills`, `actions` with `where: ["composer"]` |
| The bot's menu | `actions` with `where: ["menu"]` |
| Cards in the chat | `cards`, shown through `show_card` |

## Limits

A manifest, with its views, is at most 256 KB. At most 20 setup steps, 40 config fields, 40 commands, 12 actions, and 20 kinds of card. A view has at most 200 elements. A card's data is at most 32 KB.

## Checking an ability

`skit ability check abilities/<id>` validates the manifest against `ability.schema.json`, then checks what a schema cannot:

- every command, check, undo, field, skill, card, and outcome a manifest names exists;
- every `use` resolves to a library skill or bundle, or to a folder of the package with a SKILL.md;
- every view's element types and props are in the catalog, every `$state` path starts at a state root above, and every event names a `bucky.*` action;
- every `{name}` in a command's `run` is a declared parameter, and every `{path}` in an effect's text is under `data`, `config`, or `card`;
- every path stays inside the package.

It prints one line per problem, naming the field and the fix, and exits 1 when there is any.

## Writing one, for an agent

1. Start from what the owner should be able to do, and name the ability after that, not after its parts.
2. List the connectors it needs, and the settings the owner chooses. Every setting is a config field; never ask for one in a prompt.
3. Write setup so Bucky does everything it can: a `command` or `agent` step wherever a machine or the bot can do it, an `external` step only for what the owner alone can do.
4. Mark a skill `manual` when running it unasked would cost the owner time or surprise them, such as a long build for a one-word change; `auto` when the agent should reach for it whenever it fits.
5. Give a card only to what the owner acts on or should see at a glance. Everything else is a chat message.
6. Run `skit ability check` until it prints nothing.

## Changes from the current manifest

The current `abilities/coding/ability.json` predates this format. It maps as follows: `skills` becomes `skills` entries with `use` and `invoke`; `connectors` becomes `requires.connectors` with a `why`; `features` becomes `requires.host`; each `setup` entry becomes a `command` step with its install and remove as commands; `ui.actions` becomes `actions` with `do: { "compose": prompt }`. `examples/coding.json` is Coding in this format, with its repositories bound to the bot's and its shipping and previews set up per repository.
