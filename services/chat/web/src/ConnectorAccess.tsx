import { Plug01Icon } from "@hugeicons/core-free-icons";
import { type ComponentType, type ReactNode, useId, useState } from "react";
import { API_PROVIDERS } from "../../../gateway/src/connectors/recipes";
import type { ConnectionInfo, Settings } from "../../src/config";
import { editConnector, explain } from "./api";
import type { AccountStatus, Authorization } from "./connectionState";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Hint, Problem, Row, RowIcon, Toggle } from "./ui/panel";

export type ConnectionProps = { info: Settings; offline: boolean; onInfo: (next: Settings) => void };

export interface ConnectionApp {
  id: string;
  name: string;
  publisher: string;
  summary: string;
  description: string;
  Logo: ComponentType<{ size: number }>;
  Panel: ComponentType<AppProps>;
  abilityPanels?: Record<string, ComponentType<{ bot: string; offline: boolean }>>;
  account?: (bot: string, configured: boolean) => Promise<AccountStatus>;
  remove: (bot: string) => Promise<Settings>;
  removeHint: (connection: ConnectionInfo) => string;
}

export interface AppProps extends Omit<ConnectionProps, "onInfo"> {
  bot: string;
  app: ConnectionApp;
  connection?: ConnectionInfo;
  returned: string | null;
  fromAbility: boolean;
  busy: boolean;
  onBack: () => void;
  run: (work: () => Promise<Settings | void>) => void;
  authorize: (request: Authorization) => Promise<{ returned: string | null; info: Settings }>;
}

/** Under a connector's heading: the installed abilities that need it. */
export function NeededBy({ info, connector }: { info: Settings; connector: string }) {
  const names = (info.abilities ?? []).filter((a) => a.installed !== null && a.needs.some((n) => n.connector === connector)).map((a) => a.name);
  return names.length ? <Hint>Needed by {names.join(" and ")}.</Hint> : null;
}

export function ConnectForm({ context, onSubmit, label, loading, disabled, problem, children, onBack }: {
  context: AppProps;
  onSubmit: () => Promise<Settings | void>;
  label: string;
  loading?: boolean;
  disabled?: boolean;
  problem?: string | null;
  children: ReactNode;
  onBack?: () => void;
}) {
  const [removing, setRemoving] = useState(false);
  const { app, connection, bot, busy, offline, fromAbility, run } = context;
  const blocked = busy || offline || (!removing && (loading || disabled));
  return (
    <form className="grid min-w-0 gap-4 [overflow-wrap:anywhere]" onSubmit={(e) => {
      e.preventDefault();
      if (!blocked) run(removing ? () => app.remove(bot) : onSubmit);
    }}>
      {removing && connection ? (
        <div className="grid gap-1 text-14">
          <span className="font-medium">Remove {app.name}?</span>
          <span className="text-ink-2">{app.removeHint(connection)}</span>
        </div>
      ) : (
        <>
          {loading ? !problem && <p role="status" className="m-0 text-13 text-ink-3">Loading…</p> : children}
          {problem && <Problem>{problem}</Problem>}
        </>
      )}
      <div className="flex items-center justify-end gap-2">
        {connection && !removing && !fromAbility && !onBack && (
          <Button variant="danger-ghost" className="-ml-3 mr-auto" disabled={busy} onClick={() => setRemoving(true)}>Remove</Button>
        )}
        <Button variant="ghost" disabled={busy} onClick={removing ? () => setRemoving(false) : onBack ?? context.onBack}>
          {removing || (!fromAbility && !onBack) ? "Cancel" : "Back"}
        </Button>
        <Button variant={removing ? "danger" : "primary"} type="submit" loading={busy} disabled={blocked}>{removing ? "Remove" : label}</Button>
      </div>
    </form>
  );
}

export function ConnectorToggle({ info, id, offline, onInfo }: ConnectionProps & { id: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const c = info.connections?.find((c) => c.id === id);
  if (!c || c.pending) return null;
  return (
    <>
      {error && <span role="alert" className="text-12 text-bad">{error}</span>}
      <Toggle on={c.enabled !== false} label={`Use ${id}`} disabled={offline || busy} onChange={async (enabled) => {
        setBusy(true);
        setError("");
        try {
          onInfo(await editConnector(info.scope, id, { op: "toggle", enabled }));
        } catch (e) {
          setError(explain(e));
        } finally {
          setBusy(false);
        }
      }} />
    </>
  );
}

export function ApiConnections({ review, ...props }: ConnectionProps & { review: string | null }) {
  return props.info.connections?.filter((c) => c.proposal).map((c) => (
    <Access key={c.id} {...props} connection={c} review={review === c.id && (c.pending || c.enabled === false)} />
  ));
}

function Access({ connection: c, review, ...props }: ConnectionProps & { connection: ConnectionInfo; review: boolean }) {
  const [dialog, setDialog] = useState<"edit" | "remove" | null>(review ? "edit" : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const field = useId();
  const { provider, operations, definition, reason } = c.proposal!;
  const api = definition ? { name: "Custom API", host: definition.host, credential: definition.auth === "bearer" ? "Bearer token" : "API key (X-API-Key)", operations: {} } : API_PROVIDERS[provider];
  const descriptions: Record<string, string> = api.operations;
  const access = provider === "custom" && operations.some((op) => definition.routes[op]?.method === "POST") ? "Can send data" : "Read only";
  const title = provider === "api" ? definition.host : api.name + " · " + c.id;
  const removing = dialog === "remove";
  const problem = error && <Problem>{error}</Problem>;

  async function save(secret?: string) {
    setBusy(true);
    setError("");
    try {
      const next = await editConnector(props.info.scope, c.id, secret === undefined ? { op: "remove" } : { op: "connect", provider, operations, definition, secret });
      setDialog(null);
      props.onInfo(next);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <Row
        lead={<RowIcon icon={Plug01Icon} />}
        title={title}
        detail={c.pending ? "Needs your permission" : c.enabled === false ? "Paused" : provider === "api" ? reason : definition?.host ?? access}
        disabled={props.offline}
        onClick={() => { setError(""); setDialog("edit"); }}
        trail={c.pending && <span className="text-13 font-medium text-ink">Review</span>}
        actions={!c.pending && <ConnectorToggle {...props} id={c.id} />}
      />
      <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open && !busy) setDialog(null); }}
        title={<span className="[overflow-wrap:anywhere]">{removing ? "Remove " + title + "?" : provider === "api" && c.pending ? "Connect " + title : title}</span>}
        description={removing && <span className="mt-2 block">This deletes the connection and any saved credential for this bot.</span>}
        footer={
          <>
            {dialog === "edit" && <Button className="mr-auto" variant="danger-ghost" disabled={busy} onClick={() => setDialog("remove")}>{c.pending ? "Decline" : "Remove"}</Button>}
            <Button variant="ghost" disabled={busy} onClick={() => setDialog(null)}>Cancel</Button>
            {removing ? <Button variant="primary" className="enabled:hover:bg-bad-hover" loading={busy} onClick={() => void save()}>Remove</Button> :
              <Button form={field + "-form"} type="submit" loading={busy} disabled={props.offline} variant="primary">{c.pending ? "Connect" : "Replace key"}</Button>}
          </>
        }>
        {dialog === "edit" ? (
          <form className="grid min-w-0 gap-4" id={field + "-form"} onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const value = String(new FormData(form).get("secret") ?? "").trim();
            form.reset();
            void save(value);
          }}>
            {problem}
            <div className="grid gap-1 text-14 leading-relaxed text-ink">
              <span className="text-12 text-ink-3">Why the bot asked</span>
              <p className="m-0 [overflow-wrap:anywhere]">{reason}</p>
            </div>
            <div className="grid min-w-0 gap-2 rounded-field bg-subtle p-3 text-13 leading-relaxed [overflow-wrap:anywhere]">
              {provider === "api" ? <>
                <b className="font-medium">All permissions of this key on {definition.host}</b>
                <span className="text-ink-2">Your bot can do anything this key allows, including changing or deleting data, without asking again. Check the domain and use a key limited to what your bot needs.</span>
              </> : <>
                <b className="font-medium">{access} · {api.host}</b>
                {provider === "custom" ? operations.map((op) => {
                  const route = definition.routes[op]!;
                  const inputs = Object.entries(route.inputs).map(([key, type]) => key + " (" + type + ")");
                  return (
                    <div key={op} className="grid gap-0.5 text-ink-2">
                      <span className="font-medium text-ink">{op} · {route.method} {route.path}</span>
                      <span>Inputs · {inputs.join(", ") || "None"}</span>
                      <span>Returns · {route.rows && route.rows + " / "}{route.fields.join(", ")}</span>
                    </div>
                  );
                }) : <ul className="m-0 pl-4 text-ink-2">{operations.map((op) => <li key={op}>{descriptions[op]}</li>)}</ul>}
              </>}
            </div>
            {provider === "custom" && <Hint>Confirm that this domain belongs to the provider before entering a restricted key. The bot can repeat these requests.{access === "Can send data" && " POST requests may change data."}</Hint>}
            <input type="text" hidden readOnly name="username" autoComplete="username" value={props.info.scope + "/" + c.id} />
            <Field htmlFor={field} label={api.credential} hint="The Gateway stores the credential. The bot receives only the results." required>
              <Input id={field} name="secret" type="password" minLength={8} maxLength={4096} autoComplete="new-password" required />
            </Field>
          </form>
        ) : problem}
      </Dialog>
    </div>
  );
}
