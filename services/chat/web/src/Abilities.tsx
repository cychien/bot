import { useState } from "react";
import type { AbilityView, FieldView, StepView } from "../../src/abilities";
import type { ConfigValue } from "../../src/abilityFormat";
import type { Change, Settings } from "../../src/config";
import type { StepState } from "../../src/wire";
import { askSetup, explain } from "./api";

const STATE: Record<StepState, string> = {
  done: "Done",
  todo: "To do",
  running: "In progress",
  failed: "Failed",
  waiting: "Waiting",
  skipped: "Not needed",
};

const CONNECTORS: Record<string, string> = { github: "GitHub", slack: "Slack", google: "Google" };

/** The catalog's abilities for one bot: each offered with what it needs, or installed with its settings and the
 * setup that gets it ready, rendered from its manifest. */
export function Abilities({ info, offline, busy, apply }: { info: Settings; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean> }) {
  const abilities = info.abilities ?? [];
  if (abilities.length === 0) return null;
  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>Abilities</h3>
      </div>
      <ul className="library-list">
        {abilities.map((a) => (
          <li key={a.id}>
            <div className="library-row">
              <span className="library-text">
                <span className="library-name">{a.name}</span>
                <span className="library-detail">{a.summary}</span>
                {a.installed === null && a.needs.length > 0 && <span className="library-detail">Needs {a.needs.map((n) => CONNECTORS[n.connector] ?? n.connector).join(" and ")}, which setup connects.</span>}
              </span>
              {a.installed === null ? (
                <button className="quiet small-link" disabled={offline || busy} onClick={() => void apply({ op: "put", item: { kind: "ability", key: a.id, body: { version: a.latest } } })}>
                  Install
                </button>
              ) : (
                <button className="quiet small-link" disabled={offline || busy} onClick={() => void apply({ op: "remove", kind: "ability", key: a.id })}>
                  Remove
                </button>
              )}
            </div>
            {a.installed !== null && <Installed bot={info.scope} ability={a} offline={offline} busy={busy} apply={apply} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Installed({ bot, ability, offline, busy, apply }: { bot: string; ability: AbilityView; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean> }) {
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const setup = ability.setup;
  const ask = async (run: boolean, target: string | null = null) => {
    setAsking(true);
    setProblem(null);
    try {
      await askSetup(bot, ability.id, run, target);
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setAsking(false);
    }
  };
  const save = (values: Record<string, ConfigValue>) => apply({ op: "put", item: { kind: "ability", key: ability.id, body: { version: ability.latest, config: values } } });
  if (!setup) return null;
  const open = setup.steps.some((s) => s.rows.some((r) => r.state === "todo" || r.state === "failed"));
  return (
    <div className="ability-setup">
      <div className="ability-setup-head">
        <span className={`ability-ready${setup.ready ? "" : " warn"}`}>{setup.ready ? "Ready" : "Setting up"}</span>
        <span className="library-detail">{setup.checkedAt === null ? "Not checked yet" : `Checked ${ago(setup.checkedAt)}`}</span>
        <span className="head-actions">
          <button className="quiet small-link" disabled={offline || asking} onClick={() => void ask(false)}>
            Scan again
          </button>
          <button className="quiet small-link" disabled={offline || asking || !open} onClick={() => void ask(true)}>
            Set up
          </button>
        </span>
      </div>
      {problem && <p className="library-detail warn">{problem}</p>}
      <ol className="ability-steps">
        {setup.steps.map((step) => (
          <Step key={step.id} step={step} ability={ability} offline={offline} busy={busy || asking} onRun={(target) => void ask(true, target)} onSave={save} />
        ))}
      </ol>
    </div>
  );
}

function Step({ step, ability, offline, busy, onRun, onSave }: { step: StepView; ability: AbilityView; offline: boolean; busy: boolean; onRun: (target: string | null) => void; onSave: (values: Record<string, ConfigValue>) => Promise<boolean> }) {
  const single = step.per === null ? step.rows[0] : undefined;
  return (
    <li className="ability-step">
      <div className="ability-step-head">
        <span className="library-name">{step.title}</span>
        {single && <StateBadge state={single.state} />}
      </div>
      <span className="library-detail">
        {step.why}
        {step.optional ? " Optional." : ""}
      </span>
      {single?.detail && <span className={single.state === "failed" ? "library-detail warn" : "library-detail"}>{single.detail}</span>}
      {step.kind === "connect" && single?.state === "todo" && <span className="library-detail">Add {CONNECTORS[step.connector ?? ""] ?? step.connector} to this bot above.</span>}
      {step.kind === "external" && single && single.state !== "done" && (
        <span className="library-detail">
          {step.body}
          {step.link && (
            <>
              {" "}
              <a href={step.link} target="_blank" rel="noopener">
                Open
              </a>
            </>
          )}
        </span>
      )}
      {step.kind === "form" && ability.config && single?.state !== "skipped" && (
        <ConfigForm fields={ability.config.fields.filter((f) => step.fields.includes(f.key))} values={ability.config.values} disabled={offline || busy} onSave={onSave} />
      )}
      {step.per !== null && (
        <ul className="ability-targets">
          {step.rows.length === 0 && <li className="library-detail">None found yet. Scan again after you add one.</li>}
          {step.rows.map((row) => (
            <li key={row.target} className="ability-target">
              <span className="library-text">
                <span className="ability-target-name">{row.label}</span>
                {row.detail && <span className={row.state === "failed" ? "library-detail warn" : "library-detail"}>{row.detail}</span>}
              </span>
              <StateBadge state={row.state} />
              {(row.state === "todo" || row.state === "failed") && step.kind !== "external" && (
                <button className="quiet small-link" disabled={offline || busy} onClick={() => onRun(row.target)}>
                  Set up
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function StateBadge({ state }: { state: StepState }) {
  return <span className={`ability-state ability-state-${state}`}>{STATE[state]}</span>;
}

/** A form step's fields, saved together into the ability's config on this bot. */
function ConfigForm({ fields, values, disabled, onSave }: { fields: FieldView[]; values: Record<string, ConfigValue>; disabled: boolean; onSave: (values: Record<string, ConfigValue>) => Promise<boolean> }) {
  const [draft, setDraft] = useState<Record<string, ConfigValue>>(() => Object.fromEntries(fields.map((f) => [f.key, values[f.key] ?? null])));
  const changed = fields.some((f) => JSON.stringify(draft[f.key]) !== JSON.stringify(values[f.key] ?? null));
  const set = (key: string, value: ConfigValue) => setDraft((d) => ({ ...d, [key]: value }));
  return (
    <form
      className="ability-form"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave({ ...values, ...draft });
      }}
    >
      {fields.map((f) => (
        <Input key={f.key} field={f} value={draft[f.key] ?? null} onChange={(v) => set(f.key, v)} />
      ))}
      <button className="primary small" disabled={disabled || !changed}>
        Save
      </button>
    </form>
  );
}

function Input({ field, value, onChange }: { field: FieldView; value: ConfigValue; onChange: (value: ConfigValue) => void }) {
  const label = (
    <span className="ability-field-title">
      {field.title}
      {field.description && <span className="library-detail"> {field.description}</span>}
    </span>
  );
  if (field.type === "choice") {
    return (
      <fieldset className="ability-field">
        <legend>{label}</legend>
        {field.options.map((o) => (
          <label key={String(o.value)} className="ability-option">
            <input type="radio" name={field.key} checked={value === o.value} onChange={() => onChange(o.value)} />
            <span>
              {o.label}
              {o.description && <span className="library-detail"> {o.description}</span>}
            </span>
          </label>
        ))}
      </fieldset>
    );
  }
  if (field.type === "list" && field.options.length > 0) {
    const chosen = Array.isArray(value) ? value : [];
    return (
      <fieldset className="ability-field">
        <legend>{label}</legend>
        {field.options.map((o) => (
          <label key={String(o.value)} className="ability-option">
            <input type="checkbox" checked={chosen.includes(o.value)} onChange={(e) => onChange(e.target.checked ? [...chosen, o.value] : chosen.filter((c) => c !== o.value))} />
            <span>{o.label}</span>
          </label>
        ))}
      </fieldset>
    );
  }
  if (field.type === "toggle") {
    return (
      <label className="ability-option">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
    );
  }
  const text = field.type === "list" ? (Array.isArray(value) ? value.join("\n") : "") : value === null ? "" : String(value);
  const multiline = field.type === "longtext" || field.type === "list";
  return (
    <label className="ability-field">
      {label}
      {multiline ? (
        <textarea
          className="field"
          rows={field.type === "list" ? 3 : 4}
          value={text}
          placeholder={field.placeholder || (field.type === "list" ? "One per line" : "")}
          onChange={(e) => onChange(field.type === "list" ? e.target.value.split("\n").map((l) => l.trim()).filter(Boolean) : e.target.value)}
        />
      ) : (
        <input
          className="field"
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

/** Under a connector's heading: the installed abilities that need it. */
export function NeededBy({ info, connector }: { info: Settings; connector: string }) {
  const names = (info.abilities ?? []).filter((a) => a.installed !== null && a.needs.some((n) => n.connector === connector)).map((a) => a.name);
  return names.length ? <p className="info-needed">Needed by {names.join(" and ")}</p> : null;
}

/** In the bot's skills: what each installed ability brings, credited to it. The owner's own skills are listed apart. */
export function AbilitySkills({ info }: { info: Settings }) {
  const rows = (info.abilities ?? []).filter((a) => a.installed !== null).flatMap((a) => a.uses.map((u) => ({ ...u, ability: a.name })));
  if (rows.length === 0) return null;
  return (
    <ul className="library-list ability-skills">
      {rows.map((r) => (
        <li key={`${r.ability}:${r.use}`} className="library-row">
          <span className="library-text">
            <span className="library-name">{r.use.replace(/^\.\/skills\//, "")}</span>
            <span className="library-detail">
              From {r.ability}
              {r.invoke === "manual" ? ", started by you" : r.invoke === "auto" ? ", used when it fits" : ""}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}
