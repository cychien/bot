import { Store01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { ApiConnections, type ConnectionProps } from "./ConnectorAccess";
import { GitHub } from "./GitHub";
import { Google } from "./Google";
import { Slack } from "./Slack";
import { AddButton, Button } from "./ui/button";
import { Catalog } from "./ui/catalog";
import { Dialog } from "./ui/dialog";
import { GitHubLogo, GoogleLogo, SlackLogo } from "./ui/logos";
import { Menu, MenuItem } from "./ui/menu";
import { Group, List, Pill, Row, RowIcon } from "./ui/panel";

const APPS = [
  {
    id: "google",
    name: "Google",
    publisher: "Bucky",
    Logo: GoogleLogo,
    Panel: Google,
    summary: "Gmail, Calendar, and Drive",
    description: "Read and send email, check your calendar, and find files in Drive.",
  },
  {
    id: "slack",
    name: "Slack",
    publisher: "Bucky",
    Logo: SlackLogo,
    Panel: Slack,
    summary: "Chat with your bot in Slack",
    description: "Mention your bot in Slack and choose who can ask it for help.",
  },
  {
    id: "github",
    name: "GitHub",
    publisher: "Bucky",
    Logo: GitHubLogo,
    Panel: GitHub,
    summary: "Code and pull requests",
    description: "Read code, push branches, and open pull requests.",
  },
] as const;

type App = (typeof APPS)[number];
type Props = ConnectionProps & { bot: string; link: ReturnType<typeof connectionLink> | null };

export function connectionLink(query: URLSearchParams) {
  return { provider: APPS.find((app) => query.has(app.id))?.id, review: query.get("review") };
}

export function Connections({ link, ...props }: Props) {
  const { info, offline, onInfo } = props;
  const connections = info.connections ?? [];
  const connected = new Map(connections.filter((c) => !c.pending && !c.proposal).map((c) => [c.provider, c]));
  const installed = connections.some((c) => !c.pending);
  const [selected, setSelected] = useState<App | null>(() => APPS.find((app) => app.id === link?.provider && !connected.has(app.id)) ?? null);
  const [open, setOpen] = useState(selected !== null);

  function show(app: App | null) {
    setSelected(app);
    setOpen(true);
  }

  const needed = new Set(info.abilities?.filter((a) => a.installed !== null).flatMap((a) => a.needs.map((n) => n.connector)));
  const recommended = APPS.toSorted((a, b) => Number(needed.has(b.id)) - Number(needed.has(a.id))).slice(0, 2);

  return (
    <div>
      <Group
        title={installed ? "Connections" : "Recommended"}
        compact
        action={
          <Menu align="end" width={224} trigger={<AddButton label="Add connection" size="sm" />}>
            <MenuItem icon={Store01Icon} onSelect={() => show(null)}>Install from marketplace</MenuItem>
          </Menu>
        }
      >
        <List>
          {installed ? APPS.map((app) => {
            const connection = connected.get(app.id);
            return connection && <app.Panel key={app.id} {...props} app={app} connection={connection} />;
          }) : recommended.map((app) => (
            <Row key={app.id} lead={<RowIcon logo={app.Logo} />} title={app.name} detail={app.summary} disabled={offline} onClick={() => show(app)} />
          ))}
          {installed && <ApiConnections {...props} review={link?.review ?? null} />}
        </List>
      </Group>
      {!installed && connections.some((c) => c.pending) && (
        <Group title="Requests" compact>
          <List><ApiConnections {...props} review={link?.review ?? null} /></List>
        </Group>
      )}
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={selected ? `Connect ${selected.name}` : "Connection marketplace"}
        tile={selected && <selected.Logo size={22} />}
        width={selected ? 540 : 800}
      >
        {selected ? (
          <selected.Panel
            app={selected}
            {...props}
            onInfo={(next) => {
              setOpen(false);
              onInfo(next);
            }}
          />
        ) : (
          <Catalog noun="connections" entries={APPS.map((app) => {
            const connection = connected.get(app.id);
            return {
              id: app.id,
              name: app.name,
              publisher: app.publisher,
              icon: <RowIcon logo={app.Logo} />,
              description: app.description,
              keywords: app.summary,
              action: connection ? (
                <div className="flex h-7.5 items-center">
                  {connection.enabled === false ? <Pill>Paused</Pill> : <Pill tone="ok">Connected</Pill>}
                </div>
              ) : (
                <Button size="sm" aria-label={`Connect ${app.name}`} disabled={offline} onClick={() => setSelected(app)}>Connect</Button>
              ),
            };
          })} />
        )}
      </Dialog>
    </div>
  );
}
