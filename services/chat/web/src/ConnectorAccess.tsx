import { Key01Icon } from "@hugeicons/core-free-icons";
import { type ComponentType, type ReactNode, useId, useState } from "react";
import { credentialFields, type Binding } from "../../../gateway/src/connectors/credentials";
import { API_PROVIDERS } from "../../../gateway/src/connectors/recipes";
import type { ConnectionInfo, Settings } from "../../src/config";
import { editConnector, explain, type ConnectorChange } from "./api";
import type { AccountStatus, Authorization } from "./connectionState";
import { Button } from "./ui/button";
import { Dialog, DialogActions } from "./ui/dialog";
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
      <DialogActions>
        {connection && !removing && !fromAbility && !onBack && (
          <Button variant="danger-ghost" className="-ml-3 mr-auto" disabled={busy} onClick={() => setRemoving(true)}>Remove</Button>
        )}
        <Button variant="ghost" disabled={busy} onClick={removing ? () => setRemoving(false) : onBack ?? context.onBack}>
          {removing || (!fromAbility && !onBack) ? "Cancel" : "Back"}
        </Button>
        <Button variant={removing ? "danger" : "primary"} type="submit" loading={busy} disabled={blocked}>{removing ? "Remove" : label}</Button>
      </DialogActions>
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
    <Access key={c.id} {...props} connection={c} review={review === c.id && (c.pending || c.waiting || !!c.expansion || c.enabled === false)} />
  ));
}

/** The credentials a connection waits for, or holds: those it asks to add, where it asks for more access. */
export function credentialInputs({ proposal, expansion }: Pick<ConnectionInfo, "proposal" | "expansion">) {
  const { provider, definition } = proposal!;
  if (!definition) return [{ key: "credential", label: API_PROVIDERS[provider].credential, min: 8 }];
  const current = credentialFields(definition);
  const fields = expansion ? credentialFields(expansion.definition).filter((f) => !current.some((old) => old.key === f.key)) : current;
  return fields.map((f) => ({ key: f.key, label: fieldLabel(f), min: f.header === "Basic username" ? 1 : 8 }));
}

/** What the gateway is told once the owner entered them. */
export function grant({ proposal, expansion }: Pick<ConnectionInfo, "proposal" | "expansion">, secrets: Record<string, string>): ConnectorChange {
  const { provider, operations, definition } = proposal!;
  if (expansion && definition) return { op: "approve", definition, expansion, secret: secrets };
  return { op: "connect", provider, operations, definition, secret: provider === "api" ? secrets : Object.values(secrets)[0]! };
}

export function apiHost({ provider, definition }: NonNullable<ConnectionInfo["proposal"]>): string {
  return definition ? definition.host : API_PROVIDERS[provider].host;
}

function fieldLabel({ key, header }: Binding) {
  if (header === "Authorization" && key === "token") return "API key or token";
  return key.replace(/^basic\b/, "").replace(/[-.]/g, " ").trim().replace(/^./, s => s.toUpperCase()).replace(/\bapi\b/i, "API");
}

function Access({ connection: c, review, ...props }: ConnectionProps & { connection: ConnectionInfo; review: boolean }) {
  const [dialog, setDialog] = useState<"edit" | "remove" | "manage" | null>(review ? "edit" : null);
  const [revoke, setRevoke] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const field = useId();
  const { provider, operations, definition, reason } = c.proposal!;
  const api = definition ? { name: "Custom API", host: definition.host, operations: {} } : API_PROVIDERS[provider];
  const expansion = dialog === "edit" ? c.expansion : undefined;
  const additional = expansion?.definition.extra?.slice(provider === "api" ? definition.extra?.length ?? 0 : 0);
  const inputs = credentialInputs({ proposal: c.proposal, expansion });
  const partial = !expansion && !c.pending && inputs.length > 1;
  const descriptions: Record<string, string> = api.operations;
  const access = provider === "custom" && operations.some((op) => definition.routes[op]?.method === "POST") ? "Can send data" : "Read only";
  const duplicate = provider === "api" && props.info.connections?.some(other => other.id !== c.id && other.proposal?.definition?.host === definition.host);
  const title = provider === "api" ? (duplicate ? c.id + " · " : "") + definition.host : api.name + " · " + c.id;
  const removing = dialog === "remove";
  const problem = error && <Problem>{error}</Problem>;

  async function save(change: ConnectorChange) {
    setBusy(true);
    setError("");
    try {
      const next = await editConnector(props.info.scope, c.id, change);
      setDialog(null);
      setRevoke(null);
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
        lead={<RowIcon icon={Key01Icon} />}
        title={title}
        detail={c.pending ? "Needs your permission" : c.expansion ? "Additional access requested" : c.enabled === false ? "Paused" : c.waiting ? "Needs a new key" : provider === "api" ? reason : definition?.host ?? access}
        disabled={props.offline}
        onClick={() => { setRevoke(null); setError(""); setDialog("edit"); }}
        trail={(c.pending || c.waiting || c.expansion) && <span className="text-13 font-medium text-ink">Review</span>}
        actions={!c.pending && <ConnectorToggle {...props} id={c.id} />}
      />
      <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open && !busy) setDialog(null); }}
        title={<span className="[overflow-wrap:anywhere]">{removing ? "Remove " + title + "?" : revoke ? "Remove " + revoke + "?" : expansion ? "Review additional access" : provider === "api" && c.pending ? "Connect " + title : c.waiting ? "New key for " + title : title}</span>}
        description={removing ? "This deletes the connection and all saved credentials for this bot." : revoke ? "Only this credential will be removed. Other keys will keep working." : expansion && <span className="[overflow-wrap:anywhere]">{title}</span>}
        footer={
          <>
            {expansion && definition ? (
              <Button className="mr-auto" variant="danger-ghost" disabled={busy} onClick={() => void save({ op: "decline", definition, expansion })}>Decline</Button>
            ) : !removing && !revoke && (
              <Button className="mr-auto" variant="danger-ghost" disabled={busy} onClick={() => setDialog("remove")}>{c.pending ? "Decline" : partial ? "Disconnect" : "Remove"}</Button>
            )}
            <Button variant="ghost" disabled={busy} onClick={() => revoke ? setRevoke(null) : setDialog(null)}>Cancel</Button>
            {removing || (revoke && definition)
              ? <Button variant="danger" loading={busy} onClick={() => void save(revoke && definition ? { op: "revoke", definition, key: revoke } : { op: "remove" })}>Remove</Button>
              : <Button form={field + "-form"} type="submit" loading={busy} disabled={props.offline} variant="primary">{expansion ? "Allow access" : c.pending ? "Connect" : partial ? "Save changes" : "Replace key"}</Button>}
          </>
        }>
        {!removing && !revoke ? (
          <form key={JSON.stringify(expansion ?? c.proposal)} className="grid min-w-0 gap-4" id={field + "-form"} onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const values = Object.fromEntries(inputs.map(({ key }) => [key, String(data.get("secret-" + key) ?? "").trim()]).filter(([, value]) => value));
            if (!Object.keys(values).length) return setError("Enter at least one credential to update.");
            void save(grant({ proposal: c.proposal, expansion }, values));
          }}>
            {problem}
            <div className="grid gap-1 text-14 leading-relaxed text-ink">
              <span className="text-12 text-ink-3">{expansion ? "Why the bot needs more access" : "Why the bot asked"}</span>
              <p className="m-0 [overflow-wrap:anywhere]">{additional?.[0]?.reason ?? reason}</p>
            </div>
            <div className="grid min-w-0 gap-2 rounded-field bg-subtle p-3 text-13 leading-relaxed [overflow-wrap:anywhere]">
              {provider === "api" ? <>
                <b className="font-medium">All granted permissions on {definition.host}</b>
                <span className="text-ink-2">Your bot can use these credentials alone or together, including to change or delete data if permitted. Give it only the access it needs.</span>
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
            {expansion && (
              <div className="flex flex-wrap items-center justify-between gap-1">
                <Hint>Existing credentials stay in place{c.enabled === false ? " and this connection stays paused" : ""}.</Hint>
                <Button size="sm" variant="ghost" onClick={() => setDialog("manage")}>Manage existing access</Button>
              </div>
            )}
            {provider === "custom" && <Hint>Confirm that this domain belongs to the provider before entering a restricted key. The bot can repeat these requests.{access === "Can send data" && " POST requests may change data."}</Hint>}
            <input type="text" hidden readOnly name="username" autoComplete="username" value={props.info.scope + "/" + c.id} />
            {partial && <Hint>Leave saved credentials blank to keep them.</Hint>}
            {inputs.map(({ key, label, min }, index) => {
              const extra = !expansion && provider === "api" && definition.extra?.find(f => f.key === key.split(".")[0]);
              return (
                <Field key={key} htmlFor={field + index} label={label} required={!partial}>
                  <Input id={field + index} name={"secret-" + key} type="password" minLength={min} maxLength={4096} autoComplete="new-password" required={!partial} placeholder={partial ? "Saved" : undefined} />
                  {extra && !key.endsWith(".password") && (
                    <div className="flex items-center justify-between gap-2">
                      <Hint>{extra.reason}</Hint>
                      {!c.expansion && <Button variant="danger-ghost" size="sm" aria-label={"Remove " + extra.key} onClick={() => setRevoke(extra.key)}>Remove</Button>}
                    </div>
                  )}
                </Field>
              );
            })}
            <Hint>The Gateway stores credentials. The bot receives only the results.</Hint>
          </form>
        ) : problem}
      </Dialog>
    </div>
  );
}
