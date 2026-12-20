import { Plug01Icon } from "@hugeicons/core-free-icons";
import { type ComponentType, type ReactNode, useId, useState } from "react";
import { API_PROVIDERS } from "../../../gateway/src/connectors/recipes";
import type { ConnectionInfo, Settings } from "../../src/config";
import { editConnector, explain } from "./api";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Hint, Problem, Row, RowIcon, Toggle } from "./ui/panel";

export type ConnectionProps = { info: Settings; offline: boolean; onInfo: (next: Settings) => void };
export type AppProps = ConnectionProps & { bot: string; app: { id: string; name: string; summary: string; Logo: ComponentType<{ size: number }> }; connection?: ConnectionInfo };

export function ConnectForm({ onSubmit, label, busy, loading, disabled, problem, children }: {
  onSubmit: () => void;
  label: string;
  busy: boolean;
  loading: boolean;
  disabled: boolean;
  problem: string | null;
  children: ReactNode;
}) {
  const blocked = loading || busy || disabled;
  return (
    <form className="grid min-w-0 gap-4 [overflow-wrap:anywhere]" onSubmit={(e) => {
      e.preventDefault();
      if (!blocked) onSubmit();
    }}>
      {loading ? !problem && <p role="status" className="m-0 text-13 text-ink-3">Loading…</p> : children}
      {problem && <Problem>{problem}</Problem>}
      <Button className="justify-self-end" variant="primary" type="submit" loading={busy} disabled={blocked}>{label}</Button>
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

export function ConnectedApp({ app, connection, busy, loading, problem, onEdit, onClose, onSave, onRemove, onConfirm, mode, removeHint, saveLabel = "Save", invalid, children, ...props }: AppProps & {
  connection: ConnectionInfo;
  busy: boolean;
  loading?: boolean;
  problem: string | null;
  mode: "edit" | "remove" | "token" | null;
  onEdit: () => void;
  onClose: () => void;
  onSave: () => void;
  onRemove: () => void;
  onConfirm: () => void;
  removeHint: string;
  saveLabel?: string;
  invalid?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const removing = mode === "remove";
  return (
    <div>
      <Row
        lead={<RowIcon logo={app.Logo} />}
        title={app.name}
        detail={app.summary}
        disabled={loading || busy || props.offline}
        onClick={onEdit}
        actions={<ConnectorToggle {...props} id={connection.id} offline={props.offline || busy} />}
      />
      {problem && !mode && <Problem>{problem}</Problem>}
      <Dialog
        open={mode !== null}
        onOpenChange={(open) => { if (!open && !busy) onClose(); }}
        title={removing ? `Remove ${app.name}?` : app.name}
        tile={<app.Logo size={22} />}
        description={connection.label}
        width={520}
        footer={
          <>
            {mode === "edit" && <Button variant="danger-ghost" className="mr-auto" disabled={busy} onClick={onRemove}>Remove</Button>}
            <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button form={id} type="submit" variant={removing ? "danger" : "primary"} disabled={props.offline || (!removing && invalid)} loading={busy}>
              {removing ? "Remove" : saveLabel}
            </Button>
          </>
        }
      >
        <form className="grid min-w-0 gap-4" id={id} onSubmit={(e) => {
          e.preventDefault();
          if (props.offline || busy) return;
          if (removing) onConfirm();
          else if (!invalid) onSave();
        }}>
          {removing ? <Hint>{removeHint}</Hint> : children}
          {problem && <Problem>{problem}</Problem>}
        </form>
      </Dialog>
    </div>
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
        title={<span className="[overflow-wrap:anywhere]">{dialog === "remove" ? "Remove " + title + "?" : provider === "api" && c.pending ? "Connect " + title : title}</span>}
        footer={
          <>
            {dialog === "edit" && <Button className="mr-auto" variant="danger-ghost" disabled={busy} onClick={() => setDialog("remove")}>{c.pending ? "Decline" : "Remove"}</Button>}
            <Button variant="ghost" disabled={busy} onClick={() => setDialog(null)}>Cancel</Button>
            {dialog === "remove" ? <Button variant="primary" className="enabled:hover:bg-bad-hover" loading={busy} onClick={() => void save()}>Remove</Button> :
              <Button form={field + "-form"} type="submit" loading={busy} disabled={props.offline} variant="primary">{c.pending ? "Connect" : "Replace key"}</Button>}
          </>
        }>
        {error && <Problem>{error}</Problem>}
        {dialog === "remove" ? <Hint>This deletes the connection and any saved credential for this bot.</Hint> : dialog === "edit" && (
          <form className="grid min-w-0 gap-4" id={field + "-form"} onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const value = String(new FormData(form).get("secret") ?? "").trim();
            form.reset();
            void save(value);
          }}>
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
        )}
      </Dialog>
    </div>
  );
}
