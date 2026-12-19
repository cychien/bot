import { useState } from "react";
import { ApiConnections, type ConnectionProps } from "./ConnectorAccess";
import { GitHub } from "./GitHub";
import { Google } from "./Google";
import { Slack } from "./Slack";
import { Button } from "./ui/button";
import { BrowseButton, Catalog } from "./ui/catalog";
import { Dialog } from "./ui/dialog";
import { GitHubLogo, GoogleLogo, SlackLogo } from "./ui/logos";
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
type Props = ConnectionProps & { bot: string };

export function Connections(props: Props) {
  const { info, offline, onInfo } = props;
  const connections = info.connections ?? [];
  const connected = new Map(connections.filter((c) => !c.pending).map((c) => [c.provider, c]));
  const [selected, setSelected] = useState<App | null>(() => {
    const query = new URLSearchParams(location.search);
    return APPS.find((app) => !connected.has(app.id) && query.has(app.id)) ?? null;
  });
  const [open, setOpen] = useState(selected !== null);

  function show(app: App | null) {
    setSelected(app);
    setOpen(true);
  }

  const needed = new Set(info.abilities?.filter((a) => a.installed !== null).flatMap((a) => a.needs.map((n) => n.connector)));
  const recommended = APPS.toSorted((a, b) => Number(needed.has(b.id)) - Number(needed.has(a.id))).slice(0, 2);

  return (
    <div>
      {connected.size === 0 && (
        <Group title="Recommended">
          <List>
            {recommended.map((app) => (
              <Row key={app.id} lead={<RowIcon size="lg"><app.Logo size={19} /></RowIcon>} title={app.name} detail={app.summary} disabled={offline} onClick={() => show(app)} />
            ))}
          </List>
        </Group>
      )}
      <BrowseButton onClick={() => show(null)}>Browse connections</BrowseButton>
      <ApiConnections {...props} />
      {APPS.map(({ id, Panel }) => {
        const connection = connected.get(id);
        return connection && <Panel key={id} {...props} connection={connection} />;
      })}
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={selected ? `Connect ${selected.name}` : "Browse connections"}
        tile={selected && <selected.Logo size={22} />}
        width={selected ? 540 : 800}
      >
        {selected ? (
          <selected.Panel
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
              icon: <app.Logo size={19} />,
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
