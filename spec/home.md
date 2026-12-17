# Bot home, format 1

Status: proposed. Today the box writes instructions and skills for Claude Code alone (`~/.claude/rules/bucky.md`, `~/.claude/skills`): a session on Codex gets no instructions, and memory lives in each harness's own store, if anywhere.

A bot keeps what shapes its work (its instructions, soul, memory, skills, and abilities) in one place that no harness owns. Each harness reads it through a thin adapter, so the owner can switch a conversation from Claude Code to Codex, or to a harness added later, and the bot still knows everything it knew. Nothing is converted between harnesses, and nothing exists in one harness's format only.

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
| Abilities | yes | yes | `.agents/abilities/<id>/` |

A skill or ability made in chat, by the owner or by the bot, goes where the owner says: the account (every bot), this bot, or a repository (committed there through the bot's usual landing). Account and bot scope are Bucky's settings, so they survive a new machine and show in the app with their history; repository scope travels with the repository, to every bot and to anyone who clones it.

When two have the same name, the narrower one wins: in a repository its own skill over the bot's, the bot's over the account's, and any of the owner's over one an ability brought. An ability's skill the owner copies to change it is then the owner's.

A repository's abilities are offered, never installed on their own: when a bot gets a repository that has `.agents/abilities/`, bot info shows each one with Install, because installing runs its setup.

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
                         step's state per value
<repository>/
  AGENTS.md              the repository's instructions
  .agents/skills/<name>/
  .agents/abilities/<id>/
```

Skills are folders in the Agent Skills format (`SKILL.md` and its files), which every supported harness reads. The library skills skit places live beside them in `~/.agents/skills`; the box refuses a skill of the owner's whose name one of those already has, and says so in the bot's sync status.

## Adapters

An adapter tells one harness where the tree is. It writes only pointers and generated files, rewritten on every sync and when a session starts, and never content of its own, so the tree stays the only copy. Nobody edits an adapter's files.

| | Claude Code | Codex |
|---|---|---|
| Instructions, soul, memory index | `~/.claude/CLAUDE.md`: `@~/.agents/SOUL.md`, `@~/.agents/AGENTS.md`, `@~/.agents/memory/MEMORY.md` | `~/.codex/AGENTS.md`: the same three files, inlined in that order, because Codex has no imports |
| Skills | `~/.claude/skills/<name>`: a link to each `~/.agents/skills/<name>` | reads `~/.agents/skills` itself |
| A repository's instructions | `<repository>/CLAUDE.local.md`: `@AGENTS.md`, listed in `.git/info/exclude` | reads `AGENTS.md` itself |
| A repository's skills | `<repository>/.claude/skills/<name>`: links, listed in `.git/info/exclude` | reads `.agents/skills` itself |
| MCP servers (`bucky`, `chat`, `tools`) | the session's configuration | the session's `-c` overrides |
| The harness's own memory | off | off |

An adapter never writes a file the repository tracks: `.git/info/exclude` keeps its files out of every commit. Supporting a new harness is writing one more column: where it reads instructions, skills, and MCP servers, and how to turn its own memory off.

## Memory

- One store, `~/.agents/memory`, in the format above. Each harness's own memory is off, so there are never two stores to drift apart.
- Bucky's rules in `AGENTS.md` say how to read and write it: one fact per file, an index line per file, update before adding, and delete what turned out wrong. The rules are the same on every harness, so a memory written on Claude Code reads the same on Codex.
- The box sends every change to the Desk, where it is a version of the bot's settings by the bot: bot info shows the memories, their history, and Undo, and the owner can edit them there. A new or replaced machine gets them back in its bundle.
- Two writes of the same memory keep the later one; the earlier stays in its history.

## Soul

The bot's soul is a setting of the bot, written to `~/.agents/SOUL.md` and read first on every harness, before the instructions.

## Switching harness

A conversation's history reaches the new harness through the handoff, as it does today. Everything else was never the old harness's: the new one reads the same tree, through its own adapter, on its first turn. What cannot carry over is a harness's own session (its cache and its internal transcript), and the handoff stands in for it.
