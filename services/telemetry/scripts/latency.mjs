import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { ACCOUNT_ID, BOT_ID } from "../../gateway/src/identity.ts";

export function reportSql(account, bot, hours) {
  if (!ACCOUNT_ID.test(account ?? "") || !BOT_ID.test(bot ?? "") || !Number.isInteger(hours) || hours < 1 || hours > 168) {
    throw new Error("Specify --account ACCOUNT --bot BOT and a window of 1 to 168 hours");
  }
  return `WITH scoped AS (
    SELECT event, success, duration_ms, attrs, machine, ts, attrs->>'sample' AS sample,
      CASE WHEN source = 'gateway' THEN tool ELSE COALESCE(model, 'default') END AS model,
      CASE WHEN source = 'gateway' THEN COALESCE(attrs->>'transport', 'unknown') ELSE attrs->>'harness' END AS harness,
      CASE WHEN source = 'gateway' THEN attrs->>'credential_source' ELSE COALESCE(attrs->>'effort','auto') END AS effort,
      CASE WHEN source = 'gateway' THEN CASE WHEN (attrs->>'subject') LIKE '%/responses' OR (attrs->>'subject') LIKE '%/messages' THEN 'inference' ELSE 'other' END
        WHEN attrs->>'replayed' THEN 'replayed'
        WHEN attrs->>'attachments' THEN 'attachments'
        WHEN attrs->>'box_first_tool_ms' IS NOT NULL OR attrs->>'first_tool_ms' IS NOT NULL THEN 'tools'
        ELSE attrs->>'process' END AS mode
    FROM events
    WHERE account = '${account}' AND resolved_bot = '${bot}'
      AND ts BETWEEN (unixepoch() - ${hours * 3600}) * 1000 AND (unixepoch()+1)*1000
      AND ((source = 'desk' AND event IN ('chat.turn','chat.browser'))
        OR (source = 'gateway' AND event = 'gateway.call' AND tool LIKE 'model.%' AND attrs->>'gateway_ms' IS NOT NULL))
  ), paired AS (
    SELECT model, harness, effort, mode, success,
      MAX(CASE WHEN event = 'chat.turn' THEN attrs END) AS turn,
      MAX(CASE WHEN event = 'chat.browser' THEN attrs END) AS browser
    FROM scoped
    WHERE event IN ('chat.turn', 'chat.browser') AND success = 1 AND mode <> 'replayed'
      AND typeof(sample) = 'text' AND sample <> ''
    GROUP BY sample, machine, ts, model, harness, effort, mode, success
    HAVING COUNT(*) = 2 AND MIN(event) <> MAX(event)
  ), measures AS (
    SELECT event, model, harness, effort, mode, success, metric.key AS phase, metric.value AS ms
    FROM scoped, json_each(json_object(
      'total', CASE WHEN event = 'gateway.call' THEN (attrs->>'gateway_ms') + (attrs->>'upstream_headers_ms') ELSE duration_ms END, 'ack', attrs->>'ack_ms', 'dispatch', attrs->>'sent_ms',
      'accepted', attrs->>'accepted_ms', 'started', attrs->>'started_ms',
      'first_text', attrs->>'first_text_ms', 'first_tool', attrs->>'first_tool_ms',
      'start_to_text', (attrs->>'first_text_ms') - (attrs->>'started_ms'),
      'box_intake', attrs->>'box_intake_ms', 'box_started', attrs->>'box_started_ms',
      'box_first_text', attrs->>'box_first_text_ms', 'box_total', attrs->>'box_complete_ms',
      'gateway', attrs->>'gateway_ms', 'headers', attrs->>'upstream_headers_ms'
    )) AS metric WHERE metric.type IN ('integer', 'real') AND metric.value >= 0
    UNION ALL
    SELECT 'chat.path', model, harness, effort, mode, success, metric.key, metric.value
    FROM paired, json_each(json_object(
      'browser_desk_start', (browser->>'started_ms') - (turn->>'started_ms'),
      'desk_box_start', (turn->>'started_ms') - (turn->>'sent_ms') - (turn->>'box_started_ms'),
      'outside_box_first_text', (browser->>'first_text_ms') - (turn->>'box_first_text_ms')
    )) AS metric WHERE metric.type IN ('integer', 'real') AND metric.value >= 0
  ), ranked AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY event, model, harness, effort, mode, success, phase ORDER BY ms) AS n,
      COUNT(*) OVER (PARTITION BY event, model, harness, effort, mode, success, phase) AS samples FROM measures
  )
  SELECT event, model, harness, effort, mode, success, phase, samples,
    MAX(CASE WHEN n = (samples+1)/2 THEN ms END) AS p50_ms,
    MAX(CASE WHEN n = (samples*95+99)/100 THEN ms END) AS p95_ms
  FROM ranked GROUP BY event, model, harness, effort, mode, success, phase, samples
  ORDER BY event, model, harness, effort, mode, success, phase`;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { account: { type: "string" }, bot: { type: "string" }, hours: { type: "string", default: "24" }, remote: { type: "boolean" } } });
  const sql = reportSql(values.account, values.bot, Number(values.hours));
  if (!values.remote) console.log(sql);
  else {
    const data = execFileSync("wrangler", ["d1", "execute", "telemetry", "--remote", "--json", "--command", sql], { encoding: "utf8", maxBuffer: 4_000_000 });
    const rows = JSON.parse(data)[0].results;
    if (!rows.length) console.log("No samples for this bot and window.");
    else console.table(rows);
  }
}
