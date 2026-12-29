import { Key01Icon, Shield01Icon } from "@hugeicons/core-free-icons";
import { type FormEvent, Fragment, useContext, useEffect, useId, useState } from "react";
import { API_PROVIDERS } from "../../../gateway/src/connectors/recipes";
import type { ConnectionInfo, Settings } from "../../src/config";
import { botInfo, editConnector, explain } from "./api";
import { CardClose, CardHead, CardState } from "./cardParts";
import { AddressSetup, addressIcon } from "./Addresses";
import { APPS, useConnectionAccounts, useConnectionSetup } from "./Connections";
import { type ConnectionApp, SecretInput, Steps } from "./ConnectorAccess";
import { credentialInputs, grant } from "./keyFields";
import { BotFiles } from "./MessageText";
import { Button, ButtonAnchor } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Icon } from "./ui/icon";

interface Props {
  id: string;
  title: string;
  reason: string;
  /** For an address of the bot's own, its kind. */
  address: string;
  open: boolean;
  outcome: string | null;
  offline: boolean;
  onDismiss: () => void;
}

const settingsUrl = (bot: string, id: string) => `/bots/${encodeURIComponent(bot)}/info?section=connections&${APPS.some((app) => app.id === id) ? id : `review=${encodeURIComponent(id)}`}`;

/** A long hostname breaks after a dot. */
const byLabel = (title: string) => title.split(/(?<=\.)/).map((part, i) => <Fragment key={i}>{part}<wbr /></Fragment>);

/** The bot asks for a connection: the owner makes it right here, and the card then says so. */
export function ConnectCard({ id, title, reason, address, open, outcome, offline, onDismiss }: Props) {
  const bot = useContext(BotFiles)!;
  const app = APPS.find((app) => app.id === id);
  const [info, setInfo] = useState<Settings | null>(null);
  const [problem, setProblem] = useState("");
  const [attempt, retry] = useState(0);
  const done = outcome === "Connected";

  useEffect(() => {
    if (!open || offline) return;
    let live = true;
    setProblem("");
    botInfo(bot).then((next) => { if (live) setInfo(next); }, (error) => { if (live) setProblem(explain(error)); });
    return () => { live = false; };
  }, [bot, open, offline, attempt]);

  const connection = info?.connections?.find((c) => c.id === id && (c.proposal || c.address));
  const mark = app ? <app.Logo size={22} /> : <Icon icon={address ? addressIcon(address) : Key01Icon} size={20} />;
  const tile = app ? "brand" : "bot";
  const name = byLabel(done ? title.replace(/^Connect (.+?)( again)?$/, "$1") : title);
  if (!open) {
    return (
      <CardHead mark={mark} tile={tile} title={name} detail={done && id === "slack" ? "Invite the bot to a channel to use it there." : reason} trail={
        <span className="flex shrink-0 flex-col items-end gap-1">
          <CardState good={done}>{outcome}</CardState>
          {done && <a className="card-link" href={settingsUrl(bot, id)}>Manage</a>}
        </span>
      } />
    );
  }
  return (
    <>
      <CardHead mark={mark} tile={tile} title={name} detail={reason} trail={!connection && <CardClose label="Not now" onClick={onDismiss} />} />
      {problem ? (
        <p className="card-problem">{problem} <button type="button" className="card-link" onClick={() => retry(attempt + 1)}>Try again</button></p>
      ) : app ? (
        info ? <AppSetup app={app} info={info} offline={offline} onInfo={setInfo} /> : <Button size="sm" variant="primary" className="self-start" disabled>Connect</Button>
      ) : connection?.address ? (
        <AddressSetup bot={bot} connection={connection} offline={offline} onInfo={setInfo} onDismiss={onDismiss} />
      ) : connection ? (
        <KeyForm bot={bot} connection={connection} offline={offline} onInfo={setInfo} onDismiss={onDismiss} />
      ) : info && <a className="card-link self-start" href={settingsUrl(bot, id)}>Open Connections</a>}
    </>
  );
}

function AppSetup({ app, info, offline, onInfo }: { app: ConnectionApp; info: Settings; offline: boolean; onInfo: (next: Settings) => void }) {
  const accounts = useConnectionAccounts(info, offline, [app]);
  const setup = useConnectionSetup({ info, offline, onInfo }, accounts, null);
  const { loading, ended, action } = setup.state(app);
  return (
    <>
      <Button size="sm" variant="primary" className="self-start" loading={!!setup.busy} disabled={offline || loading} onClick={() => setup.show(app)}>{action === "Configure" ? "Connect" : action}</Button>
      {!setup.app && setup.feedback}
      <Dialog open={!!setup.app} onOpenChange={(open) => { if (!open && !setup.busy) setup.back(); }} title={`${ended ? "Reconnect" : "Connect"} ${app.name}`} tile={<app.Logo size={22} />} width={540}>
        {setup.editor}
        {setup.feedback}
      </Dialog>
    </>
  );
}

/** A key goes from this field to the gateway's vault, and never into the chat. The host comes from what the Desk keeps, not
 * from what the bot wrote. */
function KeyForm({ bot, connection, offline, onInfo, onDismiss }: { bot: string; connection: ConnectionInfo; offline: boolean; onInfo: (next: Settings) => void; onDismiss: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"save" | "decline" | null>(null);
  const [problem, setProblem] = useState("");
  const field = useId();
  const proposal = connection.proposal!;
  const { expansion, id } = connection;
  const inputs = credentialInputs(connection);
  const entered = inputs.filter(({ key, min }) => (values[key]?.trim().length ?? 0) >= min);
  // The keys of a connection that works already can be replaced one by one.
  const ready = connection.pending || expansion ? entered.length === inputs.length : entered.length > 0;

  async function run(kind: "save" | "decline", work: () => Promise<Settings>) {
    setBusy(kind);
    setProblem("");
    try {
      onInfo(await work());
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setBusy(null);
    }
  }

  function decline() {
    if (expansion && proposal.provider === "api") return run("decline", () => editConnector(bot, id, { op: "decline", definition: proposal.definition, expansion }));
    if (connection.pending) return run("decline", () => editConnector(bot, id, { op: "remove" }));
    onDismiss();
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (ready && !busy) void run("save", () => editConnector(bot, id, grant(connection, Object.fromEntries(entered.map(({ key }) => [key, values[key]!.trim()])))));
  }

  // What a hand-made set of requests can do takes more room to judge than a card has.
  if (proposal.provider === "custom") {
    return (
      <div className="flex gap-2">
        <ButtonAnchor size="sm" variant="primary" href={settingsUrl(bot, id)}>Review</ButtonAnchor>
        <Button size="sm" loading={busy === "decline"} disabled={offline || !!busy} onClick={() => void decline()}>Not now</Button>
      </div>
    );
  }
  return (
    <form className="grid min-w-0 gap-2.5" onSubmit={save}>
      {connection.steps && <Steps>{connection.steps}</Steps>}
      <input type="text" hidden readOnly name="username" autoComplete="username" value={`${bot}/${id}`} />
      {inputs.map(({ key, label, min, max }, i) => (
        <div key={key} className="grid min-w-0 gap-1">
          <label htmlFor={field + i} className="text-13 font-medium text-ink-2">{label}</label>
          <SecretInput
            id={field + i}
            placeholder="Paste it here"
            minLength={min}
            maxLength={max}
            disabled={offline || !!busy}
            onValue={(value) => setValues((entered) => ({ ...entered, [key]: value }))}
          />
        </div>
      ))}
      <p className="m-0 text-13 leading-[1.5] text-ink-2 [overflow-wrap:anywhere]">
        {proposal.provider === "api" ? <>Used only for <b className="font-medium text-ink">{proposal.definition.host}</b>. Your bot can do there whatever this key allows.</>
          : proposal.provider === "env" ? "Programs on your bot’s computer use it, so your bot can do whatever this key allows."
          : <>Read only, on <b className="font-medium text-ink">{API_PROVIDERS[proposal.provider].host}</b>.</>}
      </p>
      {problem && <p role="alert" className="card-problem">{problem}</p>}
      <div className="flex gap-2">
        <Button size="sm" type="submit" variant="primary" loading={busy === "save"} disabled={!ready || offline || !!busy}>Save securely</Button>
        <Button size="sm" loading={busy === "decline"} disabled={offline || !!busy} onClick={() => void decline()}>Not now</Button>
      </div>
      <p className="m-0 flex items-center gap-1.5 text-12 text-ink-3"><Icon icon={Shield01Icon} size={14} />{proposal.provider === "env" ? "Stored safely, and kept out of the chat." : "Stored safely. Your bot never sees it."}</p>
    </form>
  );
}
