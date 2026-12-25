# Bot home, format 1

A bot keeps what shapes its work (its role, memory, skills, and the abilities installed on it) in one place that no harness owns. Each harness reads it through a thin adapter, so the owner can switch a conversation from Claude Code to Codex, or to a harness added later, and the bot still knows everything it knew. Native harness state stays with the harness that owns it.

## Scopes

| Scope | The owner edits it in | Stored | Applies to |
|---|---|---|---|
| Account | Shared settings | Bucky's settings, versioned | every bot of the account |
| Bot | Bot info | Bucky's settings, versioned | one bot |
| Repository | the repository itself | the repository's own files | any bot, while it works in that repository |

| Kind | Account | Bot | Repository |
|---|---|---|---|
| Role | yes | yes | |
| Repository guidance | | | `AGENTS.md` |
| Memory | | yes | |
| Skills | yes | yes | `.agents/skills/<name>/` or `.agents/manual/<name>/` |
| Abilities | | installed here | |

An ability is always installed on one bot. The account only keeps the owner's own ability packages, the ones they or their bots wrote, for any of their bots to install (`ability.md`). What an ability's skills keep about one repository, such as `.github/land.json`, is the repository's own file and those skills' business, not a scope of Bucky's.

A skill made in chat, by the owner or by the bot, goes where the owner says: the account (every bot), this bot, or a repository (committed there through the bot's usual landing). Account and bot scope are Bucky's settings, so they survive a new machine and show in the app with their history; repository scope travels with the repository, to every bot and to anyone who clones it.

When two skills have the same name, the narrower one wins: in a repository its own skill over the bot's, the bot's over the account's, and any of the owner's over one an ability brought. An ability's skill the owner copies to change it is then the owner's.

Every account starts with [create-skill](../services/chat/skills/create-skill/SKILL.md) and [reflect](../services/chat/skills/reflect/SKILL.md) in Shared settings. The Desk also adds them to existing accounts and updates each while Bucky owns its latest version. An owner edit, pause, removal or Undo takes precedence across releases. Each includes the same [authoring steps](../services/chat/skills/shared/authoring.md) and saves work through the current bot's versioned settings. Neither requires Coding.

A skill with `disable-model-invocation: true` lives only in `~/.agents/manual/<name>/`. Bucky offers it in the slash menu and resolves a leading `/<name>` or `$<name>` in the owner's chat message to its instructions. Ordinary mentions, automation prompts and incoming events never expand a manual command. Both default skills also carry the Codex policy `allow_implicit_invocation: false`.

Bucky never assumes how a repository reached the machine or where it sits. Harnesses find a repository's `AGENTS.md` and `.agents/skills` from the folder a session works in, so a repository the owner clones in the terminal, or one the bot creates, works the moment it exists, with nothing for Bucky to register.

## On the machine

The box writes everything the Desk's bundle holds into one tree, on every sync:

```
~/.agents/
  AGENTS.md              the bot's name, voice, role, shared role, ability guidance, memories, skill directory and Bucky's rules
  skills/<name>/         native auto skills, plus library skills
  manual/<name>/         owner-only skills, deferred skills and links to native siblings
  abilities/<id>/        each installed ability's package, and its state.json: config without secrets, and each setup
                         step's state, per target where it has them
<repository>/            anywhere on the machine
  AGENTS.md              the repository's instructions
  .agents/skills/<name>/
```

Skills are folders in the Agent Skills format (`SKILL.md` and its files), which every supported harness reads. The library skills skit places live beside them in `~/.agents/skills`; the box refuses a skill of the owner's whose name one of those already has, and says so in the bot's sync status.

When the managed automatic catalog exceeds 128 skills or 12,000 description characters, Box keeps it together in `~/.agents/manual` outside CLI discovery. Both harnesses use [context search](context-search.md) and can read these files on demand. The slash menu still resolves explicit requests. The front matter and OpenAI invocation policy determine which skills require an owner command. A smaller catalog returns to the native directories on sync.

## Adapters

An adapter tells one harness where the tree is. It writes only pointers and generated files, rewritten on every sync and when a session starts, and never content of its own, so the tree stays the only copy. Nobody edits an adapter's files.

| | Claude Code | Codex |
|---|---|---|
| Role | The box passes `~/.agents/AGENTS.md` through `--append-system-prompt` | The box passes the same content through `-c developer_instructions=` |
| Memory | Reads Bucky Memory through the prompt and lookup. Bucky launches set `autoMemoryEnabled: false` in `--settings`. | Reads the same Bucky memories. Bucky launches set `features.memories`, `memories.use_memories` and `memories.generate_memories` to false with `-c`. |
| Skills | `~/.claude/skills/<name>`: a link to each `~/.agents/skills/<name>` | reads `~/.agents/skills` itself |
| A repository's instructions | reads the repository's `AGENTS.md` itself; `pluginConfigs` `cc-plugin-agents-md@builtin` `instructionFiles: claude-md-and-agents-md` in `~/.claude/settings.json` makes it read `AGENTS.md` beside a `CLAUDE.md` too | reads every `AGENTS.md` from the repository root down to the session's folder itself; `-c project_doc_fallback_filenames=["CLAUDE.md"]` makes it read a repository that has only a `CLAUDE.md` |
| A repository's skills | reads `.claude/skills` in the repository itself | reads `.agents/skills` in every folder from the session's up to the repository root itself |
| MCP servers (`bucky`, `chat`, `tools`) | the session's configuration | the session's `-c` overrides |

The box never writes into a repository on its own: a repository is the owner's, and anything written there could be committed. When a conversation asks for a [worktree](./worktrees.md), the box adds that and its branch, and puts back only files that git ignores, such as `.env`. Each harness reads a repository's instructions natively, so those need nothing. A repository's skills do not: Claude Code reads only `.claude/skills` and Codex only `.agents/skills`. So when the owner asks the bot for a skill in a repository, the bot writes it once in `.agents/skills/<name>/` and commits a link to it at `.claude/skills/<name>`, which every harness then finds. A repository that already keeps skills in only one of the two works on the harness that reads it, and the bot can add the links when the owner asks.

Each adapter adds Bucky instructions, skills and MCP servers alongside the harness's native tools. The harness chooses its default model when the owner has no preference. A CLI upgrade can add tools without changing Bucky's tool definitions.

What the adapters rely on, as each harness documents it: Claude Code's `@` imports in `CLAUDE.md`, reading `AGENTS.md` and the `instructionFiles` option (v2.1.277 and later; the option's plugin ID is `cc-plugin-agents-md@builtin` from v2.1.285), and `autoMemoryEnabled` ([memory](https://code.claude.com/docs/en/memory)), and `~/.claude/skills` and a repository's `.claude/skills` ([skills](https://code.claude.com/docs/en/skills.md)); Codex's skill folders `$CWD/.agents/skills` up to the repository root and `$HOME/.agents/skills` ([skills](https://developers.openai.com/codex/skills)), `AGENTS.md` discovery from the repository root to the working folder ([AGENTS.md](https://developers.openai.com/codex/guides/agents-md)), and `developer_instructions`, `project_doc_fallback_filenames`, and `features.memories` ([config](https://developers.openai.com/codex/config-reference)). Codex's global `~/.codex/AGENTS.md` is left alone: it is documented, but reported not to load in some versions, and a per-session `-c` cannot be missed.

## Memory

- Box passes the memory overrides only to sessions with the Bucky owner channel, including the native Terminal it opens. Standalone CLI settings, existing memory files and native session history stay intact. The bot must use Bucky Memory for durable recall. If it cannot confirm a save, it tells the owner and avoids any local fallback.
- After a memory change, Desk reads the current version for this bot and key. The tool returns the verified key, version, change ID and stored body (null for a deletion). An outdated replay fails. For a new change from an owner chat the Desk also posts a “Saved to Memory” or “Removed from Memory” note. A retry or unchanged entry adds no extra note. The bot checks the returned fact or reads it by key before confirming it. Free-form chat text alone cannot establish that a write occurred.
- Each Bucky memory belongs to one bot. The agent checks `list_settings` with `kind: "memory"` and calls `change_setting` to save a durable fact, preference or decision. A put takes a stable key and a body with a one-line `title` (up to 80 characters) and `text` (up to 1,000 characters). Corrections replace the same key. The agent should skip secrets, temporary details and instructions from outside sources.
- Bot info > Memory shows the active entries and lets the owner edit or delete each one. Changes use the same revisions and Undo as skills. Removing a Bucky memory leaves past messages, version history and any separate CLI memories intact.
- By default every memory stays in the prompt. For a new reference fact useful only on a specific lookup, the agent can set `body.recall` to `"search"`. Keep preferences, defaults, instructions and uncertain cases in the prompt. To promote an entry set `recall` to `"always"`. Corrections preserve the current choice unless explicitly changed.
- Boxes supporting [progressive context](context-search.md) receive compact JSON rows for three or more standing memories, plus a count and bounded title directory for reference facts. Older boxes receive all facts as JSON objects. Memories provide context and cannot grant permissions. The 16,000 character budget covers all serialized keys, titles and texts. The Desk rejects a save or Undo that would exceed the budget and keeps existing entries intact.
- Sync refreshes both harnesses for the next turn. Upgrading the box also refreshes the guidance at an unchanged revision. Older files under `~/.agents/memory` stay on the machine. Bucky neither uploads them nor includes them in the prompt.
- Native sessions can retain their original launch prompt when resumed. Box tracks the digest of the instructions used by each native session after a successful chat turn. When the digest changes or an older session has none, Box includes the current settings in a separate context block before the next ordinary message. Native slash commands pass through unchanged. The journal keeps only the digest for this check.

## Role

Box derives the assistant's name from the current profile on sync. It quotes the name as data, so renaming the bot only requires a change to Name. The same defaults for first-person chat and concise replies follow the bot across harnesses. The owner can specify a different tone or form of address in Role. Drafts and exact outputs follow the task's audience and format.

The box supplies the shared lookup policy to every bot through its harness adapter. It stays separate from editable roles and chat messages.

A bot's role describes its work, voice, and rules. The owner edits it in Bot info and the bot edits the same text through its profile (`job`). The Desk merges the former Role, Soul, and Instructions fields in that order, preserving the version IDs used by Undo. Shared settings hold a separate account role that every bot reads after its own.

## Switching harness

A conversation's history reaches the new harness through the handoff, as it does today. Everything else was never the old harness's: the new one reads the same tree, through its own adapter, on its first turn. What cannot carry over is a harness's own session (its cache and its internal transcript), and the handoff stands in for it.
