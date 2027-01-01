import { runtimeRoute, runtimeTarget } from "./runtime";
import { canUseLegacyGithub, identify, legacyCaller, machineCaller, machineSession, presentedToken, runtimeIdentity, runtimeLeases } from "./tokens";
import { machineAuth, modelProxy, type ModelRoute } from "./modelproxy";
import { gitProxy, githubApiProxy, parseGitPath, publicationTerms, publishPull } from "./gitproxy";
import { deploySecretsRoute, setupTokenRoute } from "./setup";
import { AccessError, adminEmail, sameOrigin } from "./access";
import { announcementImage, keepImage } from "./announcementImages";
import { announcements, dropDraft, parseDraft, publishAnnouncement, saveAnnouncement, withdrawAnnouncement } from "./announcements";
import { announcementsPage } from "./announcementsPage";
import type { Env } from "./env";
import { activityReport } from "./activity";
import { costReport, monthNamed } from "./costs";
import { installationTokenRoute, previewBootRoute } from "./github";
import { Ledger, type MachineKind, type Passkey, ceilingProblem, grantRequestProblem, ledger, tokenNameProblem } from "./ledger";
import { announce } from "./notices";
import { menu } from "./operations";
import { DecisionError, decide, decisionKind, decisionOptions } from "./decisions";
import { PasskeyError, assertionOptions, gatewaySite, register, registrationOptions, verifyAssertion } from "./passkey";
import type { CellId, ProviderId } from "./machine";
import { machinePool, machineSettings } from "./machinepool";
import { SPRITES } from "./machines/sprites";
import { type Signups, adminPage, approvalPage, costsPage, grantPage, messagePage, tokenCreatedPage } from "./pages";
import { betaRuns, freePlaces, invites, issueInvite, leaveWaitlist, letIn, revokeInvite, setFreePlaces, waitlist } from "./directory";
import { mailInvite } from "./invitemail";
import { spriteTokenRoute, urlAuthRoute } from "./sprites";
import { forwardLogs } from "./telemetry";
import { SESSION_HEADER, json, sha256, unauthorized } from "./util";
import { inboundHook, isInboundHook } from "./inbound";
import { inboundMail } from "./inboundMail";
import { GITHUB_INSTALLED, githubInstalled, githubSignedIn, googleConnected, googlePushed, isSlackHook, slackHooks } from "./hooks";
import { GITHUB_SIGNED_IN } from "./connectors/github";
import { polarWebhook, switchBeta } from "./billing";
import { GOOGLE_CONNECTED } from "./connectors/google";
import { KEYS_PATH, lendKey } from "./connectors/lend";
import { usagePage } from "./usagePage";

export { Ledger };
export { Vault } from "./vault";
export { MachinePool } from "./machinepool";
export { GatewayRpc } from "./rpc";

const RUN_HEADER = "x-bot-run";

/** The machine a request's bot token names, and the token's SHA-256, which the ledger checks again on every call. */
interface Machine {
  kind: MachineKind;
  bot: string;
  name: string;
  credential: string;
}

async function client(request: Request, env: Env): Promise<Machine | Response> {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match?.[1].startsWith("sg_")) return unauthorized();
  const caller = await legacyCaller(env, match[1]);
  if (!caller?.who.legacyMachine) return unauthorized();
  return { name: caller.who.legacyMachine, bot: caller.who.bot, kind: caller.kind, credential: await sha256(match[1]) };
}

async function grants(request: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  const machine = await client(request, env);
  if (machine instanceof Response) return machine;
  const book = ledger(env);
  const origin = new URL(request.url).origin;
  if (path === "/v1/grants" && request.method === "POST") {
    let body: { run?: unknown; label?: unknown; cap_usd?: unknown; basis?: unknown; commands?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "invalid_json", message: 'The body must be {"run": "<run id>", "label": "<what the run does>", "cap_usd": <dollars>, "basis": "<which paid calls>", "commands": ["<exact command>"]}.' }, 400);
    }
    if (typeof body.run !== "string" || !body.run.trim()) return json({ error: "invalid_params", message: "run must name the run." }, 400);
    const commands = body.commands ?? [];
    const problem = grantRequestProblem(body.cap_usd, body.basis ?? "", commands);
    if (problem) return json({ error: "invalid_params", message: problem }, 400);
    const capUsd = body.cap_usd as number;
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : body.run;
    const allowed = (commands as string[]).map((c) => c.trim());
    const session = request.headers.get(SESSION_HEADER);
    const asked = await book.requestGrant(machine.name, body.run.trim(), label, capUsd, String(body.basis ?? "").trim(), allowed, session, machine.credential);
    if (!asked) return unauthorized();
    const { grant, runToken } = asked;
    const approveUrl = `${origin}/approve/grant/${grant.id}`;
    if (grant.status === "pending") ctx.waitUntil(announce(env, { kind: "grant", grant: grant.id, machine: machine.name, session, label, capUsd, commands: allowed.length, approveUrl }));
    return json({ grant: grant.id, status: grant.status, run_token: runToken, approve_url: approveUrl }, 201);
  }
  const runToken = request.headers.get(RUN_HEADER);
  const grant = runToken ? await book.grantByToken(runToken) : null;
  if (!grant) return json({ error: "no_grant", message: `Send the run token from POST /v1/grants in the ${RUN_HEADER} header.` }, 404);
  if (path === "/v1/grants/current" && request.method === "GET") {
    return json({ grant: grant.id, status: grant.status, cap_usd: grant.cap_usd, spent_usd: grant.spent_usd, commands: grant.commands, approve_url: `${origin}/approve/grant/${grant.id}` });
  }
  if (path === "/v1/grants/current/end" && request.method === "POST") {
    const ended = await book.endGrant(grant.id);
    return json({ grant: grant.id, status: ended?.status, spent_usd: ended?.spent_usd });
  }
  return json({ error: "not_found" }, 404);
}

// Lets the agent that asked wait for the owner's answer instead of the owner telling it.
async function decisionStatus(request: Request, env: Env, kind: "tickets" | "grants", id: string): Promise<Response> {
  const machine = await client(request, env);
  if (machine instanceof Response) return machine;
  const book = ledger(env);
  const found = kind === "tickets" ? await book.ticket(id) : await book.grant(id);
  if (!found || found.token !== machine.name) return json({ error: "not_found", message: `This machine asked for no ${id}.` }, 404);
  return json({ id: found.id, status: found.status });
}

async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const DECISION_FIELD = async (request: Request) => String((await jsonBody(request)).decision ?? "");

// Approval pages sit outside Cloudflare Access: every decision needs the owner's passkey, which is the real authority.
async function approval(request: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  if (request.method === "POST" && !sameOrigin(request)) return json({ message: "This must be sent from the gateway's own page." }, 403);
  const book = ledger(env);
  const site = gatewaySite(request, env.RP_ID);
  const hasPasskey = async () => ((await book.passkeys(site.rpID)) as Passkey[]).length > 0;
  const step = /^\/approve\/(?:grant\/)?([tg]_[A-Za-z0-9_-]+)(?:\/(options|verify))?$/.exec(path);
  const id = step?.[1] ?? "";
  const page = path.startsWith("/approve/grant/") ? decisionKind(id) === "grant" : decisionKind(id) === "ticket";
  if (!step || !page) return messagePage("Not found", `Nothing at ${path}.`, 404);
  const back = decisionKind(id) === "grant" ? `/approve/grant/${id}` : `/approve/${id}`;
  if (!step[2] && request.method === "GET") {
    const ticket = decisionKind(id) === "ticket" ? await book.ticket(id) : null;
    const grant = decisionKind(id) === "grant" ? await book.grant(id) : null;
    if (ticket) return approvalPage(ticket, await hasPasskey());
    if (grant) return grantPage(grant, await hasPasskey(), menu());
    return messagePage(decisionKind(id) === "grant" ? "No such grant" : "No such request", `There is no ${decisionKind(id) === "grant" ? "grant" : "request"} ${id}.`, 404);
  }
  if (request.method !== "POST" || !step[2]) return json({ message: "Not found." }, 404);
  try {
    if (step[2] === "options") return json(await decisionOptions(book, site, id, await DECISION_FIELD(request)));
    const body = await jsonBody(request);
    const decided = await decide(book, site, id, String(body.challengeId), body.response);
    ctx.waitUntil(announce(env, decided));
    return json({ next: back });
  } catch (error) {
    return json({ message: error instanceof Error ? error.message : String(error) }, error instanceof DecisionError ? error.status : 400);
  }
}

const NO_PLACE = "Every place is taken. Raise the number of places, or revoke an open invite.";

async function signups(env: Env, now: number): Promise<Signups> {
  const [sent, waiting, places, beta] = await Promise.all([invites(env, now), waitlist(env, now), freePlaces(env, now), betaRuns(env)]);
  return { invites: sent, waitlist: waiting, places, beta };
}

const ANNOUNCEMENT = /^\/admin\/announcements\/(\d{1,12})\/(publish|withdraw|drop)$/;

/** What the owner tells everyone: written as a draft only they see in Bucky, then published. */
async function announcing(request: Request, env: Env, path: string, by: string): Promise<Response> {
  const url = new URL(request.url);
  const to = (place: string) => Response.redirect(new URL(`/admin/announcements${place}`, url).toString(), 303);
  const refuse = (error: string, status = 400) => json({ message: error }, status);
  const image = /^\/admin\/announcements\/images\/([^/]+)$/.exec(path);
  if (image && request.method === "GET") return (await announcementImage(env.RUNTIME, image[1]!)) ?? json({ message: "Not found." }, 404);
  if (path === "/admin/announcements" && request.method === "GET") {
    const all = await announcements(env);
    return announcementsPage(all, all.find(({ id }) => String(id) === url.searchParams.get("edit")) ?? null, env.TIMEZONE || "UTC", Date.now(), env.APP_ORIGIN ?? "");
  }
  if (path === "/admin/announcements" && request.method === "POST") {
    const form = await request.formData();
    const draft = parseDraft(form);
    if ("error" in draft) return refuse(draft.error);
    const file = form.get("image");
    const kept = file instanceof File && file.size > 0 ? await keepImage(env.RUNTIME, file) : null;
    if (kept && "error" in kept) return refuse(kept.error);
    const id = await saveAnnouncement(env, Number(form.get("id")) || null, draft, kept ? kept.image : form.get("noImage") === "1" ? null : undefined, Date.now());
    return id === null ? refuse("這則通告已經不在了。重新整理頁面再試。", 404) : json({ next: `/admin/announcements?edit=${id}` });
  }
  const step = ANNOUNCEMENT.exec(path);
  if (!step || request.method !== "POST") return messagePage("Not found", `Nothing at ${path}.`, 404);
  const id = Number(step[1]);
  const done = step[2] === "publish" ? publishAnnouncement(env, id, Date.now()) : step[2] === "withdraw" ? withdrawAnnouncement(env, id, Date.now()) : dropDraft(env, id);
  if (await done) console.log(JSON.stringify({ "event.name": `gateway.announcement_${step[2]}`, "gateway.announcement": id, by }));
  return to("");
}

async function owner(request: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  let email: string;
  try {
    email = await adminEmail(request, env);
  } catch (error) {
    if (error instanceof AccessError) return messagePage("Not allowed", error.message, error.status);
    throw error;
  }
  if (request.method === "POST" && !sameOrigin(request)) return messagePage("Not allowed", "This must be sent from the gateway's own page.", 403);
  const book = ledger(env);
  if (env.PASSKEY_RESET && (await book.resetPasskeys(env.PASSKEY_RESET))) {
    console.log(JSON.stringify({ "event.name": "gateway.passkeys_reset", mark: env.PASSKEY_RESET, by: email }));
  }
  const hasPasskey = async () => ((await book.passkeys(gatewaySite(request, env.RP_ID).rpID)) as Passkey[]).length > 0;
  const mail = (code: string, seen: number | null) => {
    const sent = mailInvite(env, code, seen, Date.now());
    // Closing the page must not stop what is under way.
    ctx.waitUntil(sent);
    return sent;
  };
  try {
    if (path === "/admin/passkeys/options" && request.method === "POST") {
      const name = String((await jsonBody(request)).name ?? "passkey");
      if (await hasPasskey()) return json({ authorize: true, ...(await assertionOptions(book, gatewaySite(request, env.RP_ID), "authorize-register", "owner", { name })) });
      if (await book.bootstrapped()) {
        const elsewhere = (await book.passkeyRPIDs()) as string[];
        const why = elsewhere.length
          ? `Your passkeys belong to ${elsewhere.join(", ")}, not ${gatewaySite(request, env.RP_ID).rpID}, so none can authorize one here`
          : "Every passkey was removed";
        return json({ message: `${why}. Deploy the gateway with a new PASSKEY_RESET to register a first one again.` }, 409);
      }
      return json(await registrationOptions(book, gatewaySite(request, env.RP_ID), email, name));
    }
    if (path === "/admin/passkeys/authorize" && request.method === "POST") {
      const body = await jsonBody(request);
      const { data } = await verifyAssertion(book, gatewaySite(request, env.RP_ID), String(body.challengeId), "authorize-register", "owner", body.response as never);
      return json(await registrationOptions(book, gatewaySite(request, env.RP_ID), email, String((data as { name?: string }).name ?? "passkey")));
    }
    if (path === "/admin/passkeys/register" && request.method === "POST") {
      const body = await jsonBody(request);
      await register(book, gatewaySite(request, env.RP_ID), String(body.challengeId), body.response as never);
      return json({ next: "/admin" });
    }
    if (path === "/admin" && request.method === "GET") {
      return adminPage({
        email,
        status: await book.status(),
        tokens: await book.tokens(),
        tickets: await book.tickets(),
        grants: await book.grants(),
        passkeys: await book.passkeys(gatewaySite(request, env.RP_ID).rpID),
        bootstrapped: await book.bootstrapped(),
        audit: await book.audit(),
        ceiling: await book.dailyGrantCeiling(),
        clientDevices: await book.clientSessions(),
        pool: await machinePool(env).view(),
        target: await runtimeTarget(env).catch(() => undefined),
        signups: await signups(env, Date.now()).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })),
        appOrigin: env.APP_ORIGIN ?? null,
        now: Date.now(),
      });
    }
    if (path === "/admin/usage" && request.method === "GET") return usagePage(await activityReport(env, Date.now()));
    if (path.startsWith("/admin/announcements")) return announcing(request, env, path, email);
    if (path === "/admin/costs" && request.method === "GET") {
      return costsPage(await costReport(env, monthNamed(new URL(request.url).searchParams.get("month"), Date.now())));
    }
    if (path === "/admin/invites" && request.method === "POST") {
      const note = String((await request.formData()).get("note") ?? "").trim();
      if (!note) return messagePage("Could not do that", "Say who the invite is for, so you know it again on this page.", 400);
      const issued = await issueInvite(env, note, Date.now());
      if (!issued) return messagePage("Could not do that", NO_PLACE, 409);
      console.log(JSON.stringify({ "event.name": "gateway.invite_issued", "gateway.invite": issued.code, by: email }));
      return Response.redirect(new URL("/admin#invites", request.url).toString(), 303);
    }
    const endInvite = /^\/admin\/invites\/([A-Z2-7]{12})\/revoke$/.exec(path);
    if (endInvite && request.method === "POST") {
      await revokeInvite(env, endInvite[1], Date.now());
      return Response.redirect(new URL("/admin#invites", request.url).toString(), 303);
    }
    const mailAgain = /^\/admin\/invites\/([A-Z2-7]{12})\/mail$/.exec(path);
    if (mailAgain && request.method === "POST") {
      const seen = String((await request.formData()).get("seen") ?? "");
      await mail(mailAgain[1], seen ? Number(seen) : null);
      return Response.redirect(new URL("/admin#invites", request.url).toString(), 303);
    }
    if (path === "/admin/places" && request.method === "POST") {
      const typed = String((await request.formData()).get("places") ?? "").trim();
      if (typed && !/^\d{1,7}$/.test(typed)) return messagePage("Could not do that", "Places are a whole number, or empty for no limit.", 400);
      await setFreePlaces(env, typed ? Number(typed) : null);
      return Response.redirect(new URL("/admin#invites", request.url).toString(), 303);
    }
    if (path === "/admin/beta" && request.method === "POST") {
      const asked = (await request.formData()).get("beta");
      if (asked !== "on" && asked !== "off") return messagePage("Could not do that", "The beta is on or off.", 400);
      console.log(JSON.stringify({ "event.name": "gateway.beta_asked", beta: asked, by: email }));
      const switched = switchBeta(env, asked === "on");
      ctx.waitUntil(switched);
      await switched;
      return Response.redirect(new URL("/admin#beta", request.url).toString(), 303);
    }
    if (path === "/admin/waitlist" && request.method === "POST") {
      const form = await request.formData();
      const subject = String(form.get("subject") ?? "");
      if (form.get("do") === "remove") {
        await leaveWaitlist(env, subject);
      } else {
        const kept = await letIn(env, subject, Date.now());
        if (kept === "full") return messagePage("Could not do that", NO_PLACE, 409);
        if (kept !== "gone" && !(await mail(kept.code, null))) return Response.redirect(new URL("/admin#invites", request.url).toString(), 303);
      }
      return Response.redirect(new URL("/admin#waitlist", request.url).toString(), 303);
    }
    if (path === "/admin/machines/settings" && request.method === "POST") {
      const pool = machinePool(env);
      const edited = machineSettings(await request.formData(), await pool.view());
      if ("problem" in edited) return messagePage("Could not do that", edited.problem, 400);
      const saved = await pool.setSettings(edited.settings, edited.cells);
      if ("problems" in saved) return messagePage("Could not do that", saved.problems.join(" "), 400);
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
    if (path === "/admin/machines/state" && request.method === "POST") {
      const [providerId, cellId, state] = String((await request.formData()).get("cellState") ?? "").split(":");
      if (!providerId || !cellId || (state !== "open" && state !== "draining")) return messagePage("Could not do that", "That cell change is not one this page offers.", 400);
      const changed = await machinePool(env).setCellState(providerId as ProviderId, cellId as CellId, state);
      if ("error" in changed) return messagePage("Could not do that", changed.error, 400);
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
    if (path === "/admin/machines/cells" && request.method === "POST") {
      const form = await request.formData();
      const registered = await machinePool(env).registerCell(SPRITES, String(form.get("cell") ?? "").trim(), String(form.get("token") ?? "").trim(), null);
      if ("error" in registered) return messagePage("Could not do that", registered.error, 400);
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
    if (path === "/admin/client-code/options" && request.method === "POST") {
      return json(await assertionOptions(book, gatewaySite(request, env.RP_ID), "authorize-enroll", "owner"));
    }
    if (path === "/admin/client-code" && request.method === "POST") {
      const body = await jsonBody(request);
      await verifyAssertion(book, gatewaySite(request, env.RP_ID), String(body.challengeId), "authorize-enroll", "owner", body.response as never);
      return json({ code: await book.createEnrollCode() });
    }
    const signOut = /^\/admin\/client-sessions\/(s_[A-Za-z0-9_-]+)\/revoke$/.exec(path);
    if (signOut && request.method === "POST") {
      await book.revokeClientSession(signOut[1]);
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
    const endGrant = /^\/admin\/grants\/(g_[A-Za-z0-9_-]+)\/end$/.exec(path);
    if (endGrant && request.method === "POST") {
      const before = await book.grant(endGrant[1]);
      const ended = await book.endGrant(endGrant[1]);
      if (before && ended && before.status !== "ended") ctx.waitUntil(announce(env, { kind: "decided", id: ended.id, status: "ended", session: ended.session }));
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
    if (path === "/admin/ceiling" && request.method === "POST") {
      const raw = String((await request.formData()).get("usd") ?? "").trim();
      const usd = raw === "" ? null : Number(raw);
      const problem = ceilingProblem(usd);
      if (problem) return messagePage("Could not do that", problem, 400);
      await book.setDailyGrantCeiling(usd);
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
    if (path === "/admin/tokens" && request.method === "POST") {
      const name = String((await request.formData()).get("name") ?? "");
      const problem = tokenNameProblem(name);
      if (problem) return messagePage("Could not do that", problem, 400);
      return tokenCreatedPage(name, await book.createToken(name));
    }
    const revoke = /^\/admin\/tokens\/([A-Za-z0-9._-]+)\/revoke$/.exec(path);
    if (revoke && request.method === "POST") {
      for (const ended of await book.revokeToken(revoke[1])) {
        ctx.waitUntil(announce(env, { kind: "decided", id: ended.id, status: "ended", session: ended.session }));
      }
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PasskeyError || request.headers.get("content-type")?.includes("application/json")) return json({ message }, 400);
    return messagePage("Could not do that", message, 400);
  }
  return messagePage("Not found", `Nothing at ${path}.`, 404);
}

export default {
  email: (message: ForwardableEmailMessage, env: Env): Promise<void> => inboundMail(message, env),

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (isSlackHook(path)) return slackHooks(request, env, ctx);
    if (path === GITHUB_INSTALLED && request.method === "GET") return githubInstalled(env, new URL(request.url));
    if (path === GITHUB_SIGNED_IN && request.method === "GET") return githubSignedIn(env, new URL(request.url));
    if (path === GOOGLE_CONNECTED && request.method === "GET") return googleConnected(env, new URL(request.url));
    if (isInboundHook(path)) return inboundHook(request, env);
    if (path === "/hooks/google" && request.method === "POST") return googlePushed(env, request, ctx);
    if (path === "/hooks/polar" && request.method === "POST") return polarWebhook(env, request);
    const model = /^\/model\/(anthropic|openai|chatgpt)(\/.*)$/.exec(path);
    if (model) return modelProxy(request, env, ctx, model[1] as ModelRoute, model[2]);
    if (path.startsWith("/git/")) {
      const git = parseGitPath(request.method, path, url.search);
      return git ? gitProxy(request, env, ctx, git) : json({ message: "Only git's smart-HTTP paths are proxied." }, 404);
    }
    if (path === "/github/auto-merge" && request.method === "GET") return publicationTerms(request, env, url.searchParams);
    if (path === "/github/auto-merge" && request.method === "POST") return publishPull(request, env, ctx);
    if (path.startsWith("/github/api/")) return githubApiProxy(request, env, ctx, path, url.search);
    if (/^\/v1\/machine\/runtime(?:\/[0-9a-f]{64})?$/.test(path)) return runtimeRoute(request, env, path);
    if (path === "/v1/machine/session" && request.method === "POST") {
      const challenge = request.headers.get("x-bucky-challenge") ?? "";
      if (!/^[a-f0-9]{64}$/.test(challenge)) return unauthorized();
      const session = await machineSession(env, presentedToken(request) ?? "", Date.now());
      if (!session) return unauthorized();
      const { who, machine, token, expiresAt } = session;
      const delivered = await machinePool(env).deliverSession(who, machine, challenge, token, expiresAt).catch(() => false);
      return new Response(null, { status: delivered ? 204 : 503, headers: { "cache-control": "no-store" } });
    }
    if (path === "/v1/machine/auth" && request.method === "GET") {
      const token = presentedToken(request);
      const caller = await machineCaller(env, token, Date.now());
      if (!caller || !token) return unauthorized();
      const leases = caller.epoch !== null && (token.startsWith("bks1.") || request.headers.get("x-bucky-credentials") === "scoped")
        ? await runtimeLeases(env, caller, Date.now()) : undefined;
      return json(await machineAuth(env, caller.who, token, reachedAt(request, url), leases), 200, { "cache-control": "no-store" });
    }
    if (path.startsWith(KEYS_PATH) && request.method === "GET") return lendKey(request, env, path.slice(KEYS_PATH.length));
    if (path === "/v1/operations") {
      const machine = await client(request, env);
      return machine instanceof Response ? machine : json({ operations: menu() });
    }
    if (path === "/v1/status") {
      const machine = await client(request, env);
      if (machine instanceof Response) return machine;
      const runToken = request.headers.get(RUN_HEADER);
      const grant = runToken ? await ledger(env).grantByToken(runToken) : null;
      return json({ token: machine.name, ...(await ledger(env).status()), grant: grant && { id: grant.id, status: grant.status, cap_usd: grant.cap_usd, spent_usd: grant.spent_usd } });
    }
    if (path === "/otlp/v1/logs" && request.method === "POST") {
      const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      const who = !token ? null : token.startsWith("bks1.") ? await runtimeIdentity(env, token, "logs", Date.now()) : await identify(env, token, Date.now());
      return who ? forwardLogs(request, env, who) : unauthorized();
    }
    if (path.startsWith("/v1/github/") && request.method === "POST") {
      const machine = await client(request, env);
      if (machine instanceof Response) return machine;
      if (!canUseLegacyGithub(machine.kind)) return json({ message: "Use the bot's GitHub connector through the proxy." }, 403);
      if (path === "/v1/github/installation-token") return installationTokenRoute(request, env, ctx, machine.name);
      if (path === "/v1/github/setup-token") return setupTokenRoute(request, env, ctx, machine.name);
      if (path === "/v1/github/deploy-secrets") return deploySecretsRoute(request, env, ctx, machine.name);
      if (path === "/v1/github/preview-boot") return previewBootRoute(request, env, ctx, machine.name);
    }
    if (path === "/v1/sprites/url-auth" && request.method === "POST") {
      const token = presentedToken(request);
      if (token?.startsWith("bks1.")) {
        const caller = await machineCaller(env, token, Date.now(), "preview");
        if (!caller) return unauthorized();
        return urlAuthRoute(request, env, ctx, { kind: "bot", who: caller.who, apply: data => machinePool(env).previewAuth(caller.who, data) });
      }
      const machine = await client(request, env);
      return machine instanceof Response ? machine : urlAuthRoute(request, env, ctx, machine);
    }
    if (path === "/v1/sprites/token" && request.method === "POST") {
      const machine = await client(request, env);
      return machine instanceof Response ? machine : spriteTokenRoute(request, env, machine);
    }
    const decided = /^\/v1\/(tickets|grants)\/([tg]_[A-Za-z0-9_-]+)$/.exec(path);
    if (decided && request.method === "GET") return decisionStatus(request, env, decided[1] as "tickets" | "grants", decided[2]);
    if (path === "/v1/grants" || path.startsWith("/v1/grants/")) return grants(request, env, ctx, path);
    if (path.startsWith("/approve/")) return approval(request, env, ctx, path);
    if (path === "/admin" || path.startsWith("/admin/")) return owner(request, env, ctx, path);
    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;

/** The origin a caller reached the gateway at. A tunnel (the dev stack's) hands requests on over plain HTTP, naming the
 * HTTPS they arrived on in `x-forwarded-proto`; only that upgrade is taken, never a downgrade. */
function reachedAt(request: Request, url: URL): string {
  return url.protocol === "http:" && request.headers.get("x-forwarded-proto") === "https" ? `https://${url.host}` : url.origin;
}
