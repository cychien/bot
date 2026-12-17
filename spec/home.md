# Bot home, format 1

Status: proposed. Today the box writes instructions and skills for Claude Code alone (`~/.claude/rules/bucky.md`, `~/.claude/skills`): a session on Codex gets no instructions, and memory lives in each harness's own store, if anywhere.

A bot keeps what shapes its work (its instructions, soul, memory, skills, and the abilities installed on it) in one place that no harness owns. Each harness reads it through a thin adapter, so the owner can switch a conversation from Claude Code to Codex, or to a harness added later, and the bot still knows everything it knew. Nothing is converted between harnesses, and nothing exists in one harness's format only.

## Scopes

| Scope | The owner edits it in | Stored | Applies to |
|---|---|---|---|
| Account | Shared settings | Bucky's settings, versioned | every bot of the account |
| Bot | Bot info | Bucky's settings, versioned | one bot |
| Repository | the repository itself | the repository's own files | any bot, while it works in that repository |

| Kind | Account | Bot | Repository |
|---|---|---|---|
| Instructions | yes | yes | `AGENTS.md` |
| Soul | | yes | |
| Memory | | yes | |
| Skills | yes | yes | `.agents/skills/<name>/` |
| Abilities | | installed here | |

An ability is always installed on one bot. The account only keeps the owner's own ability packages, the ones they or their bots wrote, for any of their bots to install (`ability.md`). What an ability's skills keep about one repository, such as `.github/land.json`, is the repository's own file and those skills' business, not a scope of Bucky's.

A skill made in chat, by the owner or by the bot, goes where the owner says: the account (every bot), this bot, or a repository (committed there through the bot's usual landing). Account and bot scope are Bucky's settings, so they survive a new machine and show in the app with their history; repository scope travels with the repository, to every bot and to anyone who clones it.

When two skills have the same name, the narrower one wins: in a repository its own skill over the bot's, the bot's over the account's, and any of the owner's over one an ability brought. An ability's skill the owner copies to change it is then the owner's.

Bucky never assumes how a repository reached the machine or where it sits. Harnesses find a repository's `AGENTS.md` and `.agents/skills` from the folder a session works in, so a repository the owner clones in the terminal, or one the bot creates, works the moment it exists, with nothing for Bucky to register.

## On the machine

The box writes everything the Desk's bundle holds into one tree, on every sync:

```
~/.agents/
  AGENTS.md              the account's instructions, the bot's, each ability's, then Bucky's rules, in that order
  SOUL.md                the bot's soul
  memory/
    MEMORY.md            the index: one line per memory, "- [title](file.md): hook"
    <name>.md            one memory, with name, description, and type (user, feedback, project, reference) in front matter
  skills/<name>/         every auto skill: the account's, the bot's, and the abilities'
  manual/<name>/         every manual skill (ability spec, Skills): where no harness looks on its own
  abilities/<id>/        each installed ability's package, and its state.json: config without secrets, and each setup
                         step's state, per target where it has them
<repository>/            anywhere on the machine
  AGENTS.md              the repository's instructions
  .agents/skills/<name>/
```

Skills are folders in the Agent Skills format (`SKILL.md` and its files), which every supported harness reads. The library skills skit places live beside them in `~/.agents/skills`; the box refuses a skill of the owner's whose name one of those already has, and says so in the bot's sync status.

## Adapters

An adapter tells one harness where the tree is. It writes only pointers and generated files, rewritten on every sync and when a session starts, and never content of its own, so the tree stays the only copy. Nobody edits an adapter's files.

| | Claude Code | Codex |
|---|---|---|
| Instructions and soul | `~/.claude/CLAUDE.md`: `@~/.agents/SOUL.md` and `@~/.agents/AGENTS.md` | each session's `-c developer_instructions=`: `SOUL.md` and `AGENTS.md` inlined, the same way the box already passes MCP servers |
| Memory | `autoMemoryDirectory: ~/.agents/memory` in `~/.claude/settings.json`: Claude Code's own memory reads and writes the shared store | `-c features.memories=false` (off by default; set so it stays off), and the memory index inlined after the instructions |
| Skills | `~/.claude/skills/<name>`: a link to each `~/.agents/skills/<name>` | reads `~/.agents/skills` itself |
| A repository's instructions | reads the repository's `AGENTS.md` itself; `pluginConfigs` `cc-plugin-agents-md@builtin` `instructionFiles: claude-md-and-agents-md` in `~/.claude/settings.json` makes it read `AGENTS.md` beside a `CLAUDE.md` too | reads every `AGENTS.md` from the repository root down to the session's folder itself; `-c project_doc_fallback_filenames=["CLAUDE.md"]` makes it read a repository that has only a `CLAUDE.md` |
| A repository's skills | reads `.claude/skills` in the repository itself | reads `.agents/skills` in every folder from the session's up to the repository root itself |
| MCP servers (`bucky`, `chat`, `tools`) | the session's configuration | the session's `-c` overrides |

The box never writes into a repository on its own: a repository is the owner's, and anything written there could be committed. Each harness reads a repository's instructions natively, so those need nothing. A repository's skills do not: Claude Code reads only `.claude/skills` and Codex only `.agents/skills`. So when the owner asks the bot for a skill in a repository, the bot writes it once in `.agents/skills/<name>/` and commits a link to it at `.claude/skills/<name>`, which every harness then finds. A repository that already keeps skills in only one of the two works on the harness that reads it, and the bot can add the links when the owner asks.

Supporting a new harness is writing one more column: where it reads instructions, skills, and MCP servers, and how to point its memory at the shared store or turn it off.

What the adapters rely on, as each harness documents it: Claude Code's `@` imports in `CLAUDE.md`, reading `AGENTS.md` and the `instructionFiles` option (v2.1.277 and later; the option's plugin ID is `cc-plugin-agents-md@builtin` from v2.1.285), and `autoMemoryDirectory` ([memory](https://code.claude.com/docs/en/memory.md)), and `~/.claude/skills` and a repository's `.claude/skills` ([skills](https://code.claude.com/docs/en/skills.md)); Codex's skill folders `$CWD/.agents/skills` up to the repository root and `$HOME/.agents/skills` ([skills](https://developers.openai.com/codex/skills)), `AGENTS.md` discovery from the repository root to the working folder ([AGENTS.md](https://developers.openai.com/codex/guides/agents-md)), and `developer_instructions`, `project_doc_fallback_filenames`, and `features.memories` ([config](https://developers.openai.com/codex/config-reference)). Codex's global `~/.codex/AGENTS.md` is left alone: it is documented, but reported not to load in some versions, and a per-session `-c` cannot be missed.

## Memory

- One store, `~/.agents/memory`, in the format above, which is Claude Code's own memory format. Claude Code's memory is pointed at it, and Codex's is off, so there are never two stores to drift apart.
- Bucky's rules in `AGENTS.md` say how to read and write it: one fact per file, an index line per file, update before adding, and delete what turned out wrong. The rules are the same on every harness, so a memory written on Claude Code reads the same on Codex.
- The box sends every change to the Desk, where it is a version of the bot's settings by the bot: bot info shows the memories, their history, and Undo, and the owner can edit them there. A new or replaced machine gets them back in its bundle.
- Two writes of the same memory keep the later one; the earlier stays in its history.

## Soul

The bot's soul is a setting of the bot, written to `~/.agents/SOUL.md` and read first on every harness, before the instructions.

## Switching harness

A conversation's history reaches the new harness through the handoff, as it does today. Everything else was never the old harness's: the new one reads the same tree, through its own adapter, on its first turn. What cannot carry over is a harness's own session (its cache and its internal transcript), and the handoff stands in for it.
