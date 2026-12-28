import { useEffect, useRef, useState } from "react";
import type { Settings } from "../../src/config";
import type { AbilityReturn } from "./abilitySettings";
import { botInfo, detachSlack, editConnector, explain, removeGithub, removeGoogle } from "./api";
import { CodingRepositories } from "./CodingRepositories";
import { type AccountStatus, type Authorization, connectionState } from "./connectionState";
import { authorizeInTab } from "./connectionWindow";
import { Addresses } from "./Addresses";
import { ApiConnections, type ConnectionApp, type ConnectionProps, ConnectorToggle } from "./ConnectorAccess";
import { GitHub, githubAccount } from "./GitHub";
import { Google } from "./Google";
import { Slack } from "./Slack";
import { Button } from "./ui/button";
import { Catalog, MarketplaceButton } from "./ui/catalog";
import { Dialog } from "./ui/dialog";
import { GitHubLogo, GoogleLogo, SlackLogo } from "./ui/logos";
import { ConnectedBadge, Group, List, Problem, Row, RowAction, RowIcon } from "./ui/panel";

export const APPS: ConnectionApp[] = [
  {
    id: "google",
    name: "Google",
    publisher: "Bucky",
    Logo: GoogleLogo,
    Panel: Google,
    remove: removeGoogle,
    removeHint: () => "This bot will lose access to Gmail, Calendar, and Drive. Your other bots keep their Google access.",
    summary: "Gmail, Calendar, and Drive",
    description: "Read and send email, check your calendar, and find files in Drive.",
  },
  {
    id: "slack",
    name: "Slack",
    publisher: "Bucky",
    Logo: SlackLogo,
    Panel: Slack,
    remove: detachSlack,
    removeHint: (connection) => `This deletes the bot’s app from ${connection.label}. Slack triggers will wait until you reconnect.`,
    summary: "Chat with your bot in Slack",
    description: "Mention your bot in Slack and choose who can ask it for help.",
  },
  {
    id: "github",
    name: "GitHub",
    publisher: "Bucky",
    Logo: GitHubLogo,
    Panel: GitHub,
    abilityPanels: { coding: CodingRepositories },
    account: githubAccount,
    remove: removeGithub,
    removeHint: () => "This bot will lose access to your repositories. The GitHub App stays installed for your other bots.",
    summary: "Code and pull requests",
    description: "Read code, push branches, and open pull requests.",
  },
];

type Props = ConnectionProps & { bot: string; link: ReturnType<typeof connectionLink> | null };

export function connectionLink(query: URLSearchParams) {
  const provider = APPS.find((app) => query.has(app.id))?.id;
  return { provider, returned: provider ? query.get(provider) : null, review: query.get("review") };
}

export function useConnectionAccounts(info: Settings, offline: boolean, apps = APPS) {
  const bot = info.scope;
  const [accounts, setAccounts] = useState<Record<string, { key: string; status: AccountStatus }>>({});
  const [revision, setRevision] = useState(0);
  const providers = apps.map(a => a.id).join(",");
  const attachedApps = (info.connections ?? []).filter(c => c.id === c.provider && !c.pending && !c.proposal);
  const configured = attachedApps.map(c => c.provider).join(",");
  const key = JSON.stringify([bot, revision, attachedApps.map(c => [c.id, c.label])]);

  useEffect(() => {
    if (offline) return;
    let live = true;
    const ids = new Set(providers.split(","));
    const attached = new Set(configured.split(","));
    for (const app of APPS) {
      if (!app.account || !ids.has(app.id)) continue;
      app.account(bot, attached.has(app.id)).then(
        status => { if (live) setAccounts(old => ({ ...old, [app.id]: { key, status } })); },
        () => { if (live) setAccounts(old => ({ ...old, [app.id]: { key, status: {} } })); },
      );
    }
    return () => { live = false; };
  }, [bot, providers, configured, offline, key]);

  function state(app: ConnectionApp) {
    const entry = accounts[app.id];
    const account = entry?.key === key ? entry.status : undefined;
    return {
      ...connectionState(info.connections, app.id, account),
      authorization: account?.authorize,
      loading: !!app.account && !account && !offline,
    };
  }

  function nextStep(provider: string) {
    const app = apps.find(a => a.id === provider);
    if (!app) return;
    const { action, loading } = state(app);
    if (loading) return app.summary;
    return action === "Sign in" ? `Sign in to ${app.name}` : `${action} ${app.name}`;
  }

  return { state, nextStep, refresh: () => setRevision(n => n + 1) };
}

type Selection = { app: ConnectionApp; returned: string | null };
export type ConnectionAccounts = ReturnType<typeof useConnectionAccounts>;

export function useConnectionSetup(props: ConnectionProps, accounts: ConnectionAccounts, initial: Selection | null, ability?: AbilityReturn) {
  const { info, offline, onInfo } = props;
  const { state } = accounts;
  const bot = info.scope;
  const [selection, select] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [problem, setProblem] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  function back() {
    select(null);
    setProblem("");
  }

  async function run(app: ConnectionApp, work: () => Promise<Settings | void>) {
    if (busy || offline) return;
    setBusy(app.id);
    setProblem("");
    try {
      const next = await work();
      if (next) {
        onInfo(next);
        back();
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) setProblem(explain(error));
    } finally {
      setBusy(null);
    }
  }

  async function authorize(request: Authorization) {
    const controller = new AbortController();
    pending.current = controller;
    setWaiting(true);
    let returned: string | null;
    try {
      const resume = ability && { ...ability, picker: request.provider };
      returned = await authorizeInTab(bot, request, controller.signal, resume);
    } finally {
      pending.current = null;
      setWaiting(false);
      accounts.refresh();
    }
    const next = await botInfo(bot);
    onInfo(next);
    return { returned, info: next };
  }

  function show(app: ConnectionApp, action: "setup" | "manage" = "setup") {
    const { connection, authorization } = state(app);
    if (action === "setup" && connection?.enabled === false) {
      void run(app, () => editConnector(bot, connection.id, { op: "toggle", enabled: true }));
    } else if (authorization && !(action === "manage" && connection)) {
      void run(app, async () => {
        const { returned } = await authorize(authorization);
        if (!connection || returned) select({ app, returned });
      });
    } else {
      setProblem("");
      select({ app, returned: null });
    }
  }

  const app = selection?.app;
  const editor = app && (
    <app.Panel
      info={info}
      offline={offline}
      app={app}
      bot={bot}
      connection={state(app).connection}
      fromAbility={!!ability}
      busy={!!busy}
      onBack={back}
      returned={selection.returned}
      run={(work) => void run(app, work)}
      authorize={authorize}
    />
  );
  const feedback = waiting ? (
    <div role="status" className="flex items-center justify-between gap-2 rounded-field bg-canvas px-3 py-2 text-13 text-ink-2">
      <span>Finish in the {APPS.find(a => a.id === busy)?.name} tab. This page will update automatically.</span>
      <Button variant="ghost" size="sm" onClick={() => pending.current?.abort()}>Stop waiting</Button>
    </div>
  ) : problem && <Problem>{problem}</Problem>;

  return { app, editor, feedback, busy, state, show, back };
}

export function ConnectionTitle({ app, connected }: { app: ConnectionApp; connected: boolean }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      {app.name}
      {connected && <ConnectedBadge />}
    </span>
  );
}

export function Connections({ link, ...props }: Props) {
  const { info, offline } = props;
  const connections = info.connections ?? [];
  const initial = APPS.find((app) => app.id === link?.provider);
  const [browsing, setBrowsing] = useState(false);
  const accounts = useConnectionAccounts(info, offline);
  const setup = useConnectionSetup({ ...props, onInfo: (next) => {
    props.onInfo(next);
    setBrowsing(false);
  } }, accounts, initial ? { app: initial, returned: link?.returned ?? null } : null);
  const { app, state, busy, show } = setup;
  const installed = APPS.filter(a => state(a).installed);
  const hasConnections = installed.length > 0 || connections.some(c => !c.pending);
  const needed = new Set(info.abilities?.filter((a) => a.installed !== null).flatMap((a) => a.needs.map((n) => n.connector)));
  const recommended = APPS.toSorted((a, b) => Number(needed.has(b.id)) - Number(needed.has(a.id))).slice(0, 2);

  return (
    <div>
      <Group
        title={hasConnections ? "Connections" : "Recommended"}
        compact
        action={<MarketplaceButton label="Browse connections" onClick={() => setBrowsing(true)} />}
      >
        <List>
          {(hasConnections ? installed : recommended).map((app) => {
            const { connection, connected, ended, detail, action, loading } = state(app);
            return (
              <Row
                key={app.id}
                lead={<RowIcon logo={app.Logo} />}
                title={<ConnectionTitle app={app} connected={connected} />}
                detail={detail ?? app.summary}
                disabled={offline || !!busy || loading}
                onClick={() => show(app, "manage")}
                trail={ended && <RowAction>{action}</RowAction>}
                actions={connection && !ended && <ConnectorToggle {...props} id={connection.id} offline={offline || !!busy} />}
              />
            );
          })}
          {hasConnections && <ApiConnections {...props} review={link?.review ?? null} />}
          <Addresses {...props} review={link?.review ?? null} />
        </List>
        {!app && !browsing && setup.feedback}
      </Group>
      {!hasConnections && connections.some((c) => c.pending) && (
        <Group title="Requests" compact>
          <List><ApiConnections {...props} review={link?.review ?? null} /></List>
        </Group>
      )}
      <Dialog
        open={browsing || !!app}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setBrowsing(false);
            setup.back();
          }
        }}
        title={app ? `${state(app).ended ? "Reconnect" : state(app).installed ? "Configure" : "Connect"} ${app.name}` : "Browse connections"}
        description={app ? undefined : "The accounts and tools your bot can use for you."}
        tile={app && <app.Logo size={22} />}
        width={app ? 540 : 800}
      >
        {setup.editor ?? (
          <Catalog noun="connections" entries={APPS.map((app) => {
            const { connected, action, loading } = state(app);
            return {
              id: app.id,
              name: app.name,
              publisher: app.publisher,
              icon: <RowIcon logo={app.Logo} />,
              description: app.description,
              keywords: app.summary,
              action: (
                <div className="flex items-center gap-2">
                  {connected && <ConnectedBadge />}
                  <Button size="sm" aria-label={`${action} ${app.name}`} disabled={offline || !!busy || loading} onClick={() => show(app)}>{action}</Button>
                </div>
              ),
            };
          })} />
        )}
        {(app || browsing) && setup.feedback}
      </Dialog>
    </div>
  );
}
