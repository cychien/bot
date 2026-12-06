# Project Sprites

One Fly.io Sprite per project and one per schedule (phase 2). Each holds the project's repositories, runs its Claude
Code sessions through `services/box`, and is woken and kept warm by chat's Desk through the Sprite's private URL.

Not built yet (milestone 5 of `docs/features/chat-bot/plan.md`). It will hold, in Python with the standard library
only:

- The provisioning script, on Sprites 1 (no forking from a checkpoint until Sprites 2 is available): create the Sprite,
  set its URL to private, install this repository's skills and hook-runtime, replace Fly's Claude Code configuration
  (its skills and `bypassPermissions`) with ours, write the box's `~/.agents/box/config.json`, register `box` and
  `sshd` as Sprite services, write the secrets (`BOT_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`) into the services' environment,
  and clone the project. Secrets are never baked into a template and never logged. It reads `../phase.json` and
  refuses to create a Sprite in phase 1.
- The `project` helper: map a project name to its Sprite for `fly sprites console`, `fly sprites proxy 2222:22`, and an
  SSH config entry for VS Code Remote-SSH.
