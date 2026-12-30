# telemetry

The Worker `telemetry`: the one writer of the D1 table `events` in the database `telemetry`. It decides nothing.

- `POST /otlp/v1/logs` takes OpenTelemetry logs as http/json under a bot token, checked with the gateway's
  `GatewayRpc.machineToken`: Claude Code's native events and the `telemetry` skill's hook events, which carry the
  session's running token totals. Each record becomes one row, with the common names and numbers in columns (event,
  session, agent, tool, skill, model, cost, tokens, duration, success) and the rest in `attrs`. Text attributes whose
  names suggest content (prompts, commands, inputs, outputs, emails) are dropped, so the table holds names and numbers
  only. A `gateway.call` record from a machine is dropped: only the gateway writes those.
- `TelemetryRpc.recordCall` (the gateway's binding) adds a `gateway.call` row per third-party call: the operation as
  `tool`, its cost (what the provider charged, else the estimate when the call ran or may have run, else 0), its
  duration, its outcome (`success` null when the answer was lost), and the session and agent the caller named, so a
  session's agent work and its paid calls join on the session id.
- `TelemetryRpc.usage(range)` totals model usage from Claude Code's `api_request` events and calls from `gateway.call`
  rows, for the owner's `/usage`. What the ledger charged is the gateway's (`GatewayRpc.spending`).
- `TelemetryRpc.messages(scope, range)` counts the messages an account's people sent, from `chat.turn` rows, for the
  gateway's `/admin/usage`.
- `TelemetryRpc.ingestLogs` takes the logs the gateway's own `/otlp/v1/logs` forwards while machines move here.

The database exists; to create it elsewhere, put the new id in `wrangler.jsonc` and apply the schema:

```
npx wrangler d1 create telemetry
npx wrangler d1 migrations apply telemetry --remote
```

Read it with `npx wrangler d1 execute telemetry --remote --command "SELECT ..."`.
