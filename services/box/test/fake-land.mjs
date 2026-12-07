#!/usr/bin/env node
// A stand-in for `land.py`, for the box's specs. `runner drain --events` appends its argv to FAKE_LAND_LOG, prints each
// line of FAKE_LAND_EVENTS (one JSON event per line, consumed so the next drain prints none), then waits while
// FAKE_LAND_HOLD exists, and exits; SIGTERM makes it print an "interrupted" event and exit, as a halted runner does.
// `runner stop <pr>` only logs its argv.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_LAND_LOG, JSON.stringify(args) + "\n");
if (args[0] === "runner" && args[1] === "drain") {
  process.on("SIGTERM", () => {
    console.log(JSON.stringify({ land: { id: "halted", kind: "interrupted", pr: "cychien/land-sandbox#12", text: "halted" } }));
    process.exit(0);
  });
  const file = process.env.FAKE_LAND_EVENTS;
  const lines = file && existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  if (file) writeFileSync(file, "");
  for (const line of lines) console.log(line);
  console.log("a line that is not an event");
  const hold = process.env.FAKE_LAND_HOLD;
  while (hold && existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 50));
}
