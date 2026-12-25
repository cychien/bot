import type { Release } from "../../box/src/runtime/release";
import type { PoolView } from "./machinepool";
import { providerName } from "./machines";
import type { ClientSession, GrantStatus, Passkey, Ticket } from "./ledger";
import type { Invite } from "./directory";
import type { menu } from "./operations";
import { escapeHtml as e, grantAsks, usd } from "./util";

const STYLE = `
:root { color-scheme: light dark; --bg: #fafaf9; --fg: #1c1917; --muted: #78716c; --line: #e7e5e4; --accent: #0f766e; --danger: #b91c1c; }
@media (prefers-color-scheme: dark) { :root { --bg: #1c1917; --fg: #f5f5f4; --muted: #a8a29e; --line: #44403c; --accent: #2dd4bf; --danger: #f87171; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px 16px 48px; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, sans-serif; }
main { max-width: 680px; margin: 0 auto; }
h1 { font-size: 1.5rem; margin: 0 0 4px; } h2 { font-size: 1.1rem; margin: 32px 0 8px; }
.muted { color: var(--muted); } .price { font-size: 2rem; font-weight: 650; margin: 16px 0 4px; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 16px 0; } dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; overflow-wrap: anywhere; }
.actions { display: flex; gap: 12px; margin-top: 24px; flex-wrap: wrap; align-items: center; }
button, input { font: inherit; } input { padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: inherit; }
button { padding: 10px 18px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: inherit; cursor: pointer; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--bg); font-weight: 600; }
button.danger { color: var(--danger); border-color: var(--danger); }
ul.alerts { margin: 0 0 12px; padding: 10px 14px 10px 30px; border: 1px solid var(--danger); border-radius: 8px; color: var(--danger); }
button:disabled { opacity: 0.5; cursor: wait; }
table { width: 100%; border-collapse: collapse; font-size: 0.9rem; } th, td { text-align: left; padding: 6px 8px 6px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 500; } .scroll { overflow-x: auto; }
form.inline { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
form.settings td { vertical-align: middle; } form.settings table input { width: 4.5em; padding: 4px 6px; }
form.settings table button { padding: 4px 10px; margin-left: 6px; font-size: 0.85rem; }
form.settings th, form.settings td { white-space: nowrap; } form.settings td .wrap { white-space: normal; } .with-cap { display: flex; align-items: center; gap: 6px; }
.cap { font-size: 0.8rem; white-space: nowrap; }
.setting-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 12px 16px; margin: 16px 0; align-items: end; }
.setting { display: flex; flex-direction: column; gap: 4px; font-size: 0.9rem; } .setting span:empty { display: none; } .setting span { color: var(--muted); }
details { margin-top: 24px; } summary { cursor: pointer; color: var(--muted); } details table { margin-top: 8px; }
.copy { display: flex; gap: 6px; } .copy input { min-width: 0; flex: 1; font-size: 0.85rem; } .copy button { padding: 4px 10px; font-size: 0.85rem; }
.nowrap, .runtime th, .runtime td:last-child { white-space: nowrap; } .runtime td:first-child { overflow-wrap: anywhere; }
.runtime .failed { color: var(--danger); }
.runtime .current { color: var(--accent); }
@media (max-width: 640px) {
  .runtime table, .runtime tbody { display: block; }
  .runtime tr:first-child { display: none; }
  .runtime tr { display: grid; grid-template-columns: 1.2fr 1fr 1fr; gap: 10px; border-bottom: 1px solid var(--line); padding: 12px 0; }
  .runtime td { padding: 0; border: none; }
  .runtime td:first-child { grid-column: 1 / 3; }
  .runtime td:last-child { grid-row: 1; grid-column: 3; text-align: right; white-space: normal; }
  .runtime td:nth-child(2)::before, .runtime td:nth-child(3)::before, .runtime td:nth-child(4)::before { display: block; color: var(--muted); }
  .runtime td:nth-child(2)::before { content: "Box"; }
  .runtime td:nth-child(3)::before { content: "Claude Code"; }
  .runtime td:nth-child(4)::before { content: "Codex"; }
}
.banner { padding: 12px 14px; border: 1px solid var(--line); border-radius: 8px; margin: 16px 0; }
#status:empty { display: none; } #status { color: var(--danger); }
`;

const WEBAUTHN = `
const b2a = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const a2b = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const say = (text, near) => {
  const status = document.getElementById("status");
  const row = near && near.closest(".actions, form");
  if (row) row.after(status);
  status.textContent = text;
  if (text) status.scrollIntoView({ block: "nearest" });
};
async function post(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || ("HTTP " + r.status));
  return data;
}
function credentialJSON(c) {
  const r = c.response, out = { id: c.id, rawId: b2a(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(), response: { clientDataJSON: b2a(r.clientDataJSON) } };
  if (r.attestationObject) { out.response.attestationObject = b2a(r.attestationObject); out.response.transports = r.getTransports ? r.getTransports() : []; }
  else { out.response.authenticatorData = b2a(r.authenticatorData); out.response.signature = b2a(r.signature); if (r.userHandle) out.response.userHandle = b2a(r.userHandle); }
  if (c.authenticatorAttachment) out.authenticatorAttachment = c.authenticatorAttachment;
  return out;
}
async function assert(options) {
  options.challenge = a2b(options.challenge);
  (options.allowCredentials || []).forEach((c) => { c.id = a2b(c.id); });
  return credentialJSON(await navigator.credentials.get({ publicKey: options }));
}
async function create(options) {
  options.challenge = a2b(options.challenge);
  options.user.id = a2b(options.user.id);
  (options.excludeCredentials || []).forEach((c) => { c.id = a2b(c.id); });
  return credentialJSON(await navigator.credentials.create({ publicKey: options }));
}
async function run(button, work) {
  button.disabled = true; say("", button);
  try { const done = await work(); location.href = done.next || location.href; }
  catch (err) { say(err.name === "NotAllowedError" ? "The passkey prompt was cancelled, or this browser cannot use passkeys. If this page opened inside another app, open it in Safari or Chrome." : err.message, button); button.disabled = false; }
}
`;

function page(title: string, body: string, script = ""): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)}</title><style>${STYLE}</style></head><body><main>${body}<p id="status" role="alert"></p></main>
${script ? `<script>${WEBAUTHN}\n${script}</script>` : ""}</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const when = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "");

function decide(url: string, ids: string[]): string {
  return `${ids.map((d) => `document.getElementById(${JSON.stringify(d)}).addEventListener("click", (ev) => run(ev.currentTarget, async () => {
    const { challengeId, options } = await post(${JSON.stringify(url)} + "/options", { decision: ${JSON.stringify(d)} });
    return post(${JSON.stringify(url)} + "/verify", { challengeId, response: await assert(options) });
  }));`).join("\n")}`;
}

export function approvalPage(ticket: Ticket, hasPasskey: boolean): Response {
  const pending = ticket.status === "pending";
  const actions = !pending
    ? `<p class="banner">This request is <strong>${e(ticket.status)}</strong>${ticket.decided_by ? ` by ${e(ticket.decided_by)}` : ""}.</p>`
    : hasPasskey
      ? `<div class="actions"><button class="primary" id="approve">Approve ${usd(ticket.usd)} with passkey</button>
           <button class="danger" id="deny">Deny</button></div>`
      : `<p class="banner">Register a passkey on the <a href="/admin">admin page</a> before you can approve spending.</p>`;
  return page(
    "Approve spending",
    `<h1>Approve spending</h1>
     <div class="price">${usd(ticket.usd)}</div><p class="muted">upper bound, charged at what the provider reports</p>
     <dl>
       <dt>Operation</dt><dd>${e(ticket.operation)}</dd>
       <dt>Request</dt><dd>${e(ticket.detail)}</dd>
       <dt>Asked by</dt><dd>${e(ticket.token)}</dd>
       <dt>Asked at</dt><dd>${when(ticket.created_at)}</dd>
       <dt>Expires</dt><dd>${when(ticket.expires_at)}</dd>
     </dl>
     ${actions}
     <p class="muted">Approving runs this one request once, when the agent reruns it. Either answer needs your passkey.</p>`,
    pending && hasPasskey ? decide(`/approve/${ticket.id}`, ["approve", "deny"]) : "",
  );
}

function pricesBlock(prices: ReturnType<typeof menu>): string {
  const rows = prices
    .filter((p) => p.pricing !== "free")
    .map((p) => `<tr><td>${e(p.summary)}</td><td>${e(p.pricing)}</td></tr>`)
    .join("");
  if (!rows) return "";
  return `<details><summary>Prices per call</summary><div class="scroll"><table><tbody>${rows}</tbody></table></div></details>`;
}

export function grantPage(grant: GrantStatus, hasPasskey: boolean, prices: ReturnType<typeof menu>): Response {
  const pending = grant.status === "pending";
  const end = `<form method="post" action="/admin/grants/${encodeURIComponent(grant.id)}/end">`;
  const actions = grant.status === "active"
    ? `<p class="banner">Active: ${usd(grant.spent_usd)} spent of ${usd(grant.cap_usd)}, until the run ends.</p>${end}<button class="danger">End it now</button></form>`
    : !pending
      ? `<p class="banner">This grant has <strong>${e(grant.status)}</strong>, after ${usd(grant.spent_usd)} spent.</p>`
      : hasPasskey
        ? `<div class="actions"><button class="primary" id="allow">Allow with passkey</button><button class="danger" id="decline">Decline</button></div>`
        : `<p class="banner">Register a passkey on the <a href="/admin">admin page</a> before you can allow spending.</p>`;
  return page(
    "Allow autonomous spending",
    `<h1>Allow autonomous spending</h1>
     <p>This run asks to ${e(grantAsks(grant.cap_usd, grant.commands.length))} without asking you.</p>
     ${grant.cap_usd > 0 ? `<div class="price">${usd(grant.cap_usd)}</div><p class="muted">the most it may spend: ${e(grant.basis)}</p>` : ""}
     ${grant.commands.length ? `<h2>Commands it may run, each exactly as written</h2><ul>${grant.commands.map((c) => `<li><code>${e(c)}</code></li>`).join("")}</ul>` : ""}
     <dl>
       <dt>Goal</dt><dd>${e(grant.label)}</dd>
       <dt>Run</dt><dd>${e(grant.run)}</dd>
       <dt>Machine</dt><dd>${e(grant.token)}</dd>
       <dt>Asked at</dt><dd>${when(grant.created_at)}</dd>
     </dl>
     ${actions}
     <p class="muted">Allowing lasts until the run ends. A paid call past the amount waits for you, one at a time, and any other command only you may allow is left for you.</p>
     ${pending ? pricesBlock(prices) : ""}`,
    pending && hasPasskey ? decide(`/approve/grant/${grant.id}`, ["allow", "decline"]) : "",
  );
}

export function decidedPage(title: string, text: string): Response {
  return page(title, `<h1>${e(title)}</h1><p>${e(text)}</p><p><a href="/admin">Gateway admin</a></p>`);
}

export function messagePage(title: string, text: string, status = 200): Response {
  const response = page(title, `<h1>${e(title)}</h1><p>${e(text)}</p><p><a href="/admin">Gateway admin</a></p>`);
  return new Response(response.body, { status, headers: response.headers });
}

export function tokenCreatedPage(name: string, token: string): Response {
  return page(
    "Token created",
    `<h1>Token created</h1>
     <p>Connect the machine with <code>guard.py gateway connect --url &lt;this gateway&gt; --token &lt;token&gt;</code>. The token is shown once; the gateway keeps only its hash.</p>
     <p class="banner"><code>${e(token)}</code></p>
     <p class="muted">Name: ${e(name)}. An agent on that machine can read it, and that is fine: the token can only ask, and every paid call still needs your passkey or a grant you allowed with it.</p>
     <p><a href="/admin">Back to admin</a></p>`,
  );
}

interface AdminData {
  email: string;
  status: { day: string; spent_usd: number };
  tokens: { name: string; created_at: number }[];
  tickets: Ticket[];
  grants: GrantStatus[];
  passkeys: Passkey[];
  bootstrapped: boolean;
  audit: Record<string, unknown>[];
  ceiling: number | null;
  clientDevices: ClientSession[];
  pool: PoolView;
  target?: Release | null;
  invites: Invite[] | { error: string };
  appOrigin: string | null;
  now: number;
}

/** Who may join: each invite opens one account, once, within 14 days. */
function invitesSection(invites: Invite[] | { error: string }, appOrigin: string | null, now: number): string {
  if ("error" in invites) return `<h2 id="invites">Invites</h2><p class="muted">Invites cannot be read right now: ${e(invites.error)}</p>`;
  const rows = invites.map((i) => {
    const open = i.usedBy === null && i.expiresAt > now;
    const link = `${appOrigin ?? ""}/?invite=${i.code}`;
    const status = i.usedBy !== null ? `Joined ${when(i.usedAt)}` : open ? `Open until ${when(i.expiresAt)}` : "Expired";
    return [
      e(i.note),
      open ? `<span class="copy"><input readonly value="${e(link)}" aria-label="Invite link for ${e(i.note)}"><button type="button" class="copy-link">Copy</button></span>` : `<span class="muted">${e(i.code)}</span>`,
      e(status),
      open ? `<form method="post" action="/admin/invites/${encodeURIComponent(i.code)}/revoke"><button class="danger">Revoke</button></form>` : "",
    ];
  });
  return `<h2 id="invites">Invites</h2>
     <p class="muted">Each invite link signs one person up with Google, once, within 14 days. A new account starts on the free plan.</p>
     ${table(["For", "Link", "Status", ""], rows, "No invites yet.")}
     <form method="post" action="/admin/invites" class="inline" style="margin-top:12px"><input name="note" placeholder="who it is for, e.g. Dana" required maxlength="200"><button>Make an invite</button></form>`;
}

const seconds = (ms: number) => String(ms / 1000);

export function runtimeSection(pool: PoolView, target?: Release | null): string {
  const desired = target === undefined ? "Release unavailable" : target === null ? "No release published"
    : [`Release ${target.revision}`, `box ${target.box.version.slice(0, 10)}`, target.claude && `Claude Code ${target.claude.version}`, target.codex && `Codex ${target.codex.version}`].filter(Boolean).join(" · ");
  const rows = pool.cells.flatMap((cell) => cell.residents.map(({ machine, bot, phase, wakeMs, runtime }) => {
    const stale = target && runtime && runtime.revision < target.revision;
    const tone = stale || !runtime ? "" : ["failed", "rolled-back"].includes(runtime.phase) ? "failed" : target && runtime.phase === "current" ? "current" : "";
    const status = !bot ? "Spare" : !runtime ? "Awaiting setup" : stale ? "Pending" : ({
      current: target ? "Up to date" : "Installed", downloading: "Downloading", waiting: "Waiting for idle",
      switching: "Starting", "rolled-back": "Rolled back", failed: "Update failed",
    })[runtime.phase];
    return [
      `<strong>${e(bot ?? machine)}</strong><br><span class="muted">${e(bot ? machine + " · " : "")}${e(phase)}${wakeMs === null ? "" : ` · <span class="nowrap">wakes in ${(wakeMs / 1000).toFixed(1)} s</span>`}</span>`,
      runtime ? e(runtime.box.slice(0, 10)) : "-",
      e(runtime?.claude ?? "-"),
      e(runtime?.codex ?? "-"),
      `<strong class="${tone}">${status}</strong>${runtime ? `<br><span class="muted">${when(runtime.at)}</span>` : ""}`,
    ];
  }));
  return `<h2 id="runtime">Runtime updates</h2><p class="muted">${e(desired)}</p>
    <div class="runtime">${table(["Machine", "Box", "Claude Code", "Codex", "Last report"], rows, "No machines yet.")}</div>`;
}

function machinesSection(pool: PoolView): string {
  const s = pool.settings;
  const field = (name: string, label: string, value: number | string, step = "1") =>
    `<label class="setting"><span>${e(label)}</span><input name="${name}" inputmode="decimal" step="${step}" value="${e(String(value))}"></label>`;
  const cells = table(
    ["Cell", "Limit", "Reserve", "Reserved", "Spares", "State", "Bots", "Awake", "In line"],
    pool.cells.map((c) => [
      e(c.cell),
      c.providerLimit === null ? `<span class="muted">not read yet</span>` : String(c.providerLimit),
      field(`cell.${c.provider}.${c.cell}.reserve`, "", c.settings.reserve),
      c.stock.free === 0 ? `<strong>${c.stock.reserved} of ${c.stock.sellable}</strong>` : `${c.stock.reserved} of ${c.stock.sellable}`,
      field(`cell.${c.provider}.${c.cell}.spares`, "", c.settings.spares),
      e(c.settings.state) +
        (c.settings.state === "open"
          ? ` <button class="danger" formaction="/admin/machines/state" name="cellState" value="${e(`${c.provider}:${c.cell}:draining`)}">Retire</button>`
          : ` <button formaction="/admin/machines/state" name="cellState" value="${e(`${c.provider}:${c.cell}:open`)}">Reopen</button>`),
      String(c.residents.filter((r) => r.bot !== null).length),
      `<span class="wrap">${e(c.residents.filter((r) => r.phase !== "asleep").map((r) => `${r.bot ?? r.machine} (${r.standing ?? r.phase})`).join(", ") || "none")}</span>`,
      String(c.waiting),
    ]),
    "No cell yet. The gateway's own Sprites organization becomes the first one when a bot is first made or woken through the pool.",
  );
  const providers = Object.entries(s.providers)
    .map(([id, p]) => field(`provider.${id}.perAccount`, `Bots of one account running at once on ${providerName(id)}`, p.perAccount))
    .join("");
  const alerts = pool.alerts.length ? `<ul class="alerts">${pool.alerts.map((a) => `<li>${e(a)}</li>`).join("")}</ul>` : "";
  return `<h2>Machines</h2>
     ${alerts}
     <form method="post" action="/admin/machines/settings" class="settings">
       ${cells}
       <div class="setting-grid">
         ${providers}
         ${field("idleTimeoutS", "Idle timeout, seconds", seconds(s.sleep.idleTimeoutMs))}
         ${field("watchWindowS", "Watch window, seconds", seconds(s.sleep.watchWindowMs))}
         ${field("lingerS", "Stay awake after an answer still in front, seconds", seconds(s.sleep.lingerMs))}
         ${field("prewakeS", "Stay awake for a routine due within, seconds", seconds(s.sleep.prewakeMs))}
         ${field("slowWakeS", "Move bots that wake slower than, seconds (0: never)", seconds(s.sleep.slowWakeMs))}
         ${field("freeSlotMargin", "Free slots per cell", s.pool.freeSlotMargin)}
         ${field("alertAt", "Alert at share of slots", s.pool.alertAt, "0.05")}
       </div>
       <button>Save machine settings</button>
     </form>
     <p class="muted">Each account holds a share of a cell's running limit, less its reserve: its bots there, up to the number above. Reserved counts the slots those shares hold of the ones the cell can sell, in bold once none is left. A new bot that needs a share no cell has left is refused as out of stock, so no account ever waits for another's bots. The running limit is the provider's own, read at every reconcile; ask the provider to raise it. A retired cell takes no new bots and keeps the ones it has; it is retired for good once its last bot is deleted, and Reopen undoes it.</p>
     <form method="post" action="/admin/machines/cells" class="inline" style="margin-top:12px">
       <input name="cell" placeholder="Fly organization slug" required pattern="[a-z0-9-]{1,40}">
       <input name="token" type="password" placeholder="its Sprites token" required autocomplete="off">
       <button>Register a cell</button>
     </form>`;
}

function table(head: string[], rows: string[][], empty: string): string {
  return rows.length
    ? `<div class="scroll"><table><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table></div>`
    : `<p class="muted">${empty}</p>`;
}

export function adminPage(data: AdminData): Response {
  const passkeys = table(
    ["Name", "Added"],
    data.passkeys.map((k) => [e(k.name), when(k.created_at)]),
    data.bootstrapped ? "No passkey is registered." : "No passkey yet. Register this device's passkey: every approval needs it.",
  );
  const registerNote = data.passkeys.length
    ? "Adding another passkey asks for one you already have first, so nothing that can drive this browser can add its own."
    : "The first passkey needs only this sign-in; every later one needs an existing passkey.";
  const grants = table(
    ["Grant", "Goal", "Machine", "Spent", "Status", ""],
    data.grants.map((g) => [
      `<a href="/approve/grant/${encodeURIComponent(g.id)}">${e(g.id)}</a>`,
      e(g.label),
      e(g.token),
      `${usd(g.spent_usd)}${g.cap_usd === null ? "" : ` of ${usd(g.cap_usd)}`}`,
      e(g.status),
      g.status === "ended" ? "" : `<form method="post" action="/admin/grants/${encodeURIComponent(g.id)}/end"><button class="danger">End</button></form>`,
    ]),
    "No grants yet.",
  );
  const tickets = table(
    ["Ticket", "Operation", "Price", "Status", "Asked"],
    data.tickets.map((t) => [`<a href="/approve/${encodeURIComponent(t.id)}">${e(t.id)}</a>`, e(t.operation), usd(t.usd), e(t.status), when(t.created_at)]),
    "No tickets.",
  );
  const tokens = table(
    ["Name", "Created", ""],
    data.tokens.map((t) => [
      e(t.name),
      when(t.created_at),
      `<form method="post" action="/admin/tokens/${encodeURIComponent(t.name)}/revoke"><button class="danger">Revoke</button></form>`,
    ]),
    "No tokens yet. Create one per machine.",
  );
  const audit = table(
    ["When", "Operation", "Estimate", "Charged", "Status", "Via", "Machine"],
    data.audit.map((c) => [
      when(c.created_at as number),
      e(String(c.operation)),
      usd(c.estimate_usd as number),
      c.actual_usd === null ? "" : usd(c.actual_usd as number),
      e(String(c.status)),
      e(String(c.via)),
      e(String(c.token)),
    ]),
    "Nothing charged yet.",
  );
  const devices = table(
    ["Device", "Signed in", "Last used", ""],
    data.clientDevices.map((d) => [
      e(d.device),
      when(d.created_at),
      when(d.last_used_at),
      `<form method="post" action="/admin/client-sessions/${encodeURIComponent(d.id)}/revoke"><button class="danger">Sign out</button></form>`,
    ]),
    "No device is signed in to the chat client.",
  );
  return page(
    "Bot gateway",
    `<h1>Bot gateway</h1><p class="muted">Signed in as ${e(data.email)}. Today (${e(data.status.day)}): ${usd(data.status.spent_usd)} spent.</p>
     <p>Every paid call needs your passkey, one by one, unless it comes from an autonomous run you allowed to spend up to an amount until it ends.</p>
     <h2>Passkeys</h2>${passkeys}
     <div class="actions"><input id="keyname" placeholder="name, e.g. MacBook Touch ID" value="${data.passkeys.length ? "" : "this device"}">
       <button class="primary" id="register">Register a passkey</button></div><p class="muted">${registerNote}</p>
     <h2>Chat client</h2>${devices}
     <div class="actions"><button id="clientcode">Make a code for a new device</button></div>
     <p class="muted" id="clientcodeout">A device whose browser has no passkey for the client yet signs in once with this code, good for five minutes. It asks for your passkey first.</p>
     ${invitesSection(data.invites, data.appOrigin, data.now)}
     <h2>Autonomous grants</h2>${grants}
     <p>${data.ceiling === null ? "No daily limit: each run is held only by the amount you allowed it." : `Runs may spend at most ${usd(data.ceiling)} a day in all; past that, each call asks you again.`}</p>
     <form method="post" action="/admin/ceiling" class="inline"><input name="usd" inputmode="decimal" placeholder="dollars a day, empty for none" value="${data.ceiling === null ? "" : data.ceiling}"><button>Set the daily limit</button></form>
     ${machinesSection(data.pool)}
     ${runtimeSection(data.pool, data.target)}
     <h2>Tickets</h2>${tickets}
     <h2>Machine tokens</h2>${tokens}
     <form method="post" action="/admin/tokens" class="inline" style="margin-top:12px"><input name="name" placeholder="name, e.g. macbook" required pattern="[A-Za-z0-9._-]{1,64}"><button>Create token</button></form>
     <h2>Charges</h2>${audit}`,
    `document.getElementById("register").addEventListener("click", (ev) => run(ev.currentTarget, async () => {
       const name = document.getElementById("keyname").value || "passkey";
       let step = await post("/admin/passkeys/options", { name });
       if (step.authorize) step = await post("/admin/passkeys/authorize", { challengeId: step.challengeId, response: await assert(step.options), name });
       return post("/admin/passkeys/register", { challengeId: step.challengeId, response: await create(step.options) });
     }));
     for (const button of document.querySelectorAll(".copy-link")) button.addEventListener("click", async () => {
       const field = button.previousElementSibling;
       field.select();
       try { await navigator.clipboard.writeText(field.value); button.textContent = "Copied"; } catch { button.textContent = "Select and copy"; }
       setTimeout(() => { button.textContent = "Copy"; }, 2000);
     });
     document.getElementById("clientcode").addEventListener("click", async (ev) => {
       const button = ev.currentTarget; button.disabled = true; say("", button);
       try {
         const step = await post("/admin/client-code/options", {});
         const { code } = await post("/admin/client-code", { challengeId: step.challengeId, response: await assert(step.options) });
         document.getElementById("clientcodeout").textContent = "Code: " + code + " (five minutes, one use)";
       } catch (err) { say(err.message, button); }
       button.disabled = false;
     });`,
  );
}
