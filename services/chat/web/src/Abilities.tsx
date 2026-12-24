import { useId, useState } from "react";
import type { AbilityView, FieldView, StepView } from "../../src/abilities";
import type { ConfigValue } from "../../src/abilityFormat";
import type { Change, Settings } from "../../src/config";
import type { Apply } from "./api";
import { type AbilityReturn, settingsSteps } from "./abilitySettings";
import { APPS, type ConnectionAccounts, ConnectionTitle, useConnectionSetup } from "./Connections";
import { abilityImage } from "./rowImages";
import { Button, ButtonAnchor } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Checkbox, Input, Textarea } from "./ui/field";
import { List, Problem, Row, RowIcon } from "./ui/panel";

const OPTION = "flex cursor-pointer items-start gap-2.5 text-13 has-disabled:cursor-default [&>:first-child]:mt-0.5";

interface AbilityDialogProps {
  open: boolean;
  onClose: () => void;
  info: Settings;
  onInfo: (next: Settings) => void;
  resume: AbilityReturn | null;
  ability: AbilityView;
  accounts: ConnectionAccounts;
  enabled: boolean;
  offline: boolean;
  busy: boolean;
  apply: Apply;
}

export function AbilityDialog({ open, onClose, info, onInfo, resume, ability, accounts, enabled, offline, busy, apply }: AbilityDialogProps) {
  const form = useId();
  const bot = info.scope;
  const [draft, setDraft] = useState<Record<string, ConfigValue>>(resume?.draft ?? {});
  const [problem, setProblem] = useState<string | null>(null);
  const values = ability.config?.values ?? {};
  const changed = Object.keys(draft).some((key) => JSON.stringify(draft[key]) !== JSON.stringify(values[key] ?? null));
  const steps = settingsSteps(ability);
  const apps = APPS.filter(a => steps.some(s => s.connector === a.id));
  const initial = apps.find(a => a.id === resume?.picker);
  const setup = useConnectionSetup({ info, offline, onInfo }, accounts,
    initial ? { app: initial, returned: resume?.returned ?? null } : null,
    { ability: ability.id, picker: null, draft });
  const { app, busy: connecting } = setup;
  const disabled = offline || busy || !!connecting;

  function close() {
    setDraft({});
    setProblem(null);
    setup.back();
    onClose();
  }

  async function submit(change: Change) {
    setProblem(null);
    const refused = await apply(change);
    if (refused === null) return true;
    setProblem(refused);
    return false;
  }

  const put = (config: Record<string, ConfigValue>) => submit({ op: "put", item: { kind: "ability", key: ability.id, body: { version: ability.latest, config } } });

  async function save() {
    if (!disabled && changed && (await put({ ...values, ...draft }))) close();
  }

  function connection(step: StepView) {
    const provider = apps.find(a => a.id === step.connector);
    if (!provider) return null;
    const { id, name, Logo } = provider;
    const { action, connected, connection, detail, loading } = setup.state(provider);
    const Panel = provider.abilityPanels?.[ability.id];
    return (
      <List key={step.id}>
        <Row
          lead={<RowIcon logo={Logo} />}
          title={<ConnectionTitle app={provider} connected={connected} />}
          detail={detail ?? step.why}
          actions={
            <Button
              size="sm"
              className="relative disabled:aria-busy:opacity-100 [&>svg]:absolute"
              aria-label={action === "Sign in" ? "Sign in to " + name : action + " " + name}
              loading={loading || connecting === id}
              disabled={disabled}
              onClick={() => setup.show(provider)}
            >
              <span className={loading || connecting === id ? "invisible" : undefined}>{action}</span>
            </Button>
          }
        />
        {open && enabled && connection && connected && !loading && Panel && <Panel key={connection.label} bot={bot} offline={offline} />}
      </List>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next || busy || connecting) return;
        if (app) setup.back();
        else close();
      }}
      title={app ? `${setup.state(app).action} ${app.name}` : ability.name}
      tile={app ? <app.Logo size={22} /> : <RowIcon kind="ability" image={abilityImage(ability.id)} />}
      description={app ? undefined : enabled ? ability.summary : "Paused"}
      width={500}
      footer={app ? null : (
        <>
          <Button variant="danger-ghost" className="-ml-3 mr-auto" disabled={disabled} aria-label={`Remove ${ability.name}`} onClick={async () => {
            if (await submit({ op: "remove", kind: "ability", key: ability.id })) close();
          }}>Remove</Button>
          {changed ? (
            <>
              <Button variant="ghost" disabled={busy || !!connecting} onClick={close}>Cancel</Button>
              <Button variant="primary" type="submit" form={form} disabled={disabled} loading={busy}>Save</Button>
            </>
          ) : (
            <Button variant="primary" disabled={busy || !!connecting} onClick={close}>Done</Button>
          )}
        </>
      )}
    >
      {setup.editor ?? (
        <>
          {enabled && ability.installed !== ability.latest && (
            <div className="flex items-center gap-3 text-13 text-ink-2">
              <span className="flex-1">Version {ability.latest} is available. You have {ability.installed}.</span>
              <Button size="sm" disabled={disabled} onClick={() => void put(values)}>Update</Button>
            </div>
          )}
          {steps.length > 0 && (
            <form id={form} onSubmit={(e) => { e.preventDefault(); void save(); }} className="-mx-1 grid max-h-[clamp(10rem,calc(100dvh-14rem),42rem)] min-w-0 gap-5 overflow-y-auto overscroll-contain px-1 pb-1 [overflow-wrap:anywhere]">
              {steps.map((step) => {
                if (step.kind === "connect") return connection(step);
                if (step.kind === "external") return (
                  <div key={step.id} className="grid justify-items-start gap-1 text-14">
                    <span className="font-medium">{step.title}</span>
                    <span className="text-13 text-ink-2">{step.body}</span>
                    {step.link && <ButtonAnchor size="sm" href={step.link} target="_blank" rel="noopener">Open</ButtonAnchor>}
                  </div>
                );
                return ability.config?.fields.filter((f) => step.fields.includes(f.key)).map((field) => (
                  <SetupField
                    key={field.key}
                    field={field}
                    value={Object.hasOwn(draft, field.key) ? draft[field.key]! : values[field.key] ?? null}
                    disabled={disabled}
                    onChange={(value) => setDraft((current) => ({ ...current, [field.key]: value }))}
                  />
                ));
              })}
            </form>
          )}
          {problem && <Problem>{problem}</Problem>}
        </>
      )}
      {setup.feedback}
    </Dialog>
  );
}

function SetupField({ field, value, disabled, onChange }: { field: FieldView; value: ConfigValue; disabled: boolean; onChange: (value: ConfigValue) => void }) {
  const label = (
    <span className="text-14 font-medium">
      {field.title}
      {field.description && <span className="block text-13 font-normal text-ink-3"> {field.description}</span>}
    </span>
  );
  if (field.type === "choice" || (field.type === "list" && field.options.length > 0)) {
    const chosen = Array.isArray(value) ? value : [];
    return (
      <fieldset disabled={disabled} className="m-0 grid min-w-0 gap-2 border-0 p-0">
        <legend className="mb-3 p-0">{label}</legend>
        {field.options.map((o) => (
          <label key={String(o.value)} className={OPTION}>
            {field.type === "choice" ? (
              <input type="radio" className="m-0 size-4 shrink-0 accent-ink" name={field.key} checked={value === o.value} onChange={() => onChange(o.value)} />
            ) : (
              <Checkbox checked={chosen.includes(o.value)} onChange={(e) => onChange(e.target.checked ? [...chosen, o.value] : chosen.filter((c) => c !== o.value))} />
            )}
            <span className="min-w-0 font-medium">
              {o.label}
              {o.description && <span className="block text-12 font-normal text-pretty text-ink-3"> {o.description}</span>}
            </span>
          </label>
        ))}
      </fieldset>
    );
  }
  if (field.type === "toggle") {
    return (
      <label className={OPTION}>
        <Checkbox disabled={disabled} checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
    );
  }
  const text = field.type === "list" ? (Array.isArray(value) ? value.join("\n") : "") : value === null ? "" : String(value);
  const multiline = field.type === "longtext" || field.type === "list";
  return (
    <label className="grid gap-1.5">
      {label}
      {multiline ? (
        <Textarea
          disabled={disabled}
          rows={field.type === "list" ? 3 : 4}
          value={text}
          placeholder={field.placeholder || (field.type === "list" ? "One per line" : "")}
          onChange={(e) => onChange(field.type === "list" ? e.target.value.split("\n").map((l) => l.trim()).filter(Boolean) : e.target.value)}
        />
      ) : (
        <Input
          disabled={disabled}
          type={field.type === "number" ? "number" : "text"}
          value={text}
          min={field.min ?? undefined}
          max={field.max ?? undefined}
          placeholder={field.placeholder}
          onChange={(e) => onChange(field.type === "number" ? (e.target.value === "" ? null : Number(e.target.value)) : e.target.value)}
        />
      )}
    </label>
  );
}
