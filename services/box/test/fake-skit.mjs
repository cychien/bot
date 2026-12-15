#!/usr/bin/env node
// A stand-in for `skit`, for the box's specs. `update --at-least <commit>` appends its argv to FAKE_SKIT_LOG, says
// "already at" for a commit listed in FAKE_SKIT_HELD, fails while FAKE_SKIT_FAIL exists, and otherwise "updates" by
// adding the commit to FAKE_SKIT_HELD and recording it in skit's state file.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_SKIT_LOG, JSON.stringify(args) + "\n");
const commit = args[args.indexOf("--at-least") + 1];
const held = existsSync(process.env.FAKE_SKIT_HELD) ? readFileSync(process.env.FAKE_SKIT_HELD, "utf8").split("\n") : [];
if (held.includes(commit)) {
  console.log(`already at ${commit.slice(0, 7)} or later`);
} else if (existsSync(process.env.FAKE_SKIT_FAIL)) {
  console.error("skit: git fetch origin main failed:\nfatal: unable to access the repository");
  process.exit(1);
} else {
  appendFileSync(process.env.FAKE_SKIT_HELD, commit + "\n");
  const home = process.env.SKIT_HOME ?? join(process.env.HOME, ".agents", "skit");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "state.json"), JSON.stringify({ commit }));
  console.log("updated 1: verify");
}
