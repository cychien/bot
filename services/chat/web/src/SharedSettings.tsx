import { useEffect, useRef, useState } from "react";
import type { Change, Item, Settings, Skill } from "../../src/config";
import { ApiError, botInfo, changeInfo } from "./api";
import { LABEL, describe, latestVersions } from "./history";
import { ModelSignIns } from "./ModelSignIns";
import { Toggle } from "./ui/panel";
import { Plan } from "./Plan";

type Editing = { kind: "instructions"; text: string } | { kind: "skill"; key: string; fresh: boolean; text: string; files: Skill["files"] };

const SCOPE = "*";


const NEW_SKILL = "---\nname: \ndescription: \n---\n\n";

/** What every bot of the account shares: the plan, model sign-ins, instructions, and skills. Reloads whenever `seq`
 * moves. */
export function SharedSettings({ seq, offline, botName, onBack }: { seq: number | undefined; offline: boolean; botName: (id: string) => string | null; onBack: () => void }) {
  const [info, setInfo] = useState<Settings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let live = true;
    botInfo(SCOPE).then(
      (next) => live && setInfo(next),
      (error: Error) => live && setProblem(error.message),
    );
    return () => {
      live = false;
    };
  }, [seq]);

  useEffect(() => {
    if (editing) dialog.current?.showModal();
    else dialog.current?.close();
  }, [editing]);

  async function apply(change: Change): Promise<boolean> {
    if (!info) return false;
    setBusy(true);
    setProblem(null);
    try {
      setInfo(await changeInfo(SCOPE, info.rev, change));
      return true;
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : "Could not save. Check the connection and try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!editing) return;
    const item: Item =
      editing.kind === "skill"
        ? { kind: "skill", key: editing.key, body: { enabled: skills.find((s) => s.key === editing.key)?.body.enabled, description: "", files: [{ path: "SKILL.md", text: editing.text }, ...editing.files.filter((f) => f.path !== "SKILL.md")] } }
        : { kind: "instructions", key: "", body: { text: editing.text } };
    if (await apply({ op: "put", item })) setEditing(null);
  }

  const items = info?.items ?? [];
  const instructions = (items.find((i) => i.kind === "instructions")?.body as { text: string } | undefined)?.text ?? "";
  const skills = items.filter((i): i is Extract<Item, { kind: "skill" }> => i.kind === "skill");
  const undoable = latestVersions(info?.history ?? []);

  return (
    <section className="info" aria-label="Shared settings">
      <header className="chat-head">
        <button className="quiet back" onClick={onBack} aria-label="Back">
          ‹
        </button>
        <div className="chat-title">
          <h2>Shared settings</h2>
          <p className="status">Every bot reads these</p>
        </div>
      </header>
      <div className="info-body">
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        {info?.detail && <p className="info-note">{info.detail}</p>}
        {!info ? (
          !problem && <p className="muted pad">Loading…</p>
        ) : (
          <>
            <Plan offline={offline} botName={botName} />
            <ModelSignIns bot={null} offline={offline} />
            <Section title="Instructions" onEdit={() => setEditing({ kind: "instructions", text: instructions })} disabled={offline}>
              <Text value={instructions} empty="Instructions every bot follows. Not set." />
            </Section>
            <section className="info-section">
              <div className="info-section-head">
                <h3>Skills</h3>
                <button className="quiet small-link" disabled={offline} onClick={() => setEditing({ kind: "skill", key: "", fresh: true, text: NEW_SKILL, files: [] })}>
                  Add
                </button>
              </div>
              {skills.length === 0 ? (
                <p className="muted info-empty">No skills shared yet.</p>
              ) : (
                <ul className="library-list">
                  {skills.map((s) => (
                    <li key={s.key} className="flex items-center gap-2 pr-3">
                      <button
                        className="library-row"
                        disabled={offline}
                        onClick={() => setEditing({ kind: "skill", key: s.key, fresh: false, text: s.body.files.find((f) => f.path === "SKILL.md")?.text ?? "", files: s.body.files })}
                      >
                        <span className="library-text">
                          <span className="library-name">{s.key}</span>
                          <span className="library-detail">{s.body.description}</span>
                        </span>
                        <span className="chevron" aria-hidden="true">
                          ›
                        </span>
                      </button>
                      <Toggle on={s.body.enabled !== false} label={`Enable ${s.key}`} disabled={offline || busy} onChange={(enabled) => void apply({ op: "put", item: { ...s, body: { ...s.body, enabled } } })} />
                    </li>
                  ))}
                </ul>
              )}
            </section>
            {info.history.length > 0 && (
              <section className="info-section">
                <div className="info-section-head">
                  <h3>History</h3>
                </div>
                <ul className="library-list">
                  {info.history.slice(0, 20).map((v) => (
                    <li key={v.id} className="history-row">
                      <span className="library-text">
                        <span className="library-name">{describe(v)}</span>
                        <span className="library-detail">
                          {when(v.at)} · {v.author === "user" ? "you" : v.author === "bucky" ? "Bucky" : v.author}
                        </span>
                      </span>
                      {undoable.has(v.id) && !v.fixed && (
                        <button className="quiet small-link" disabled={busy || offline} onClick={() => apply({ op: "undo", id: v.id })}>
                          {v.undoes === null ? "Undo" : "Redo"}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
      <dialog ref={dialog} className="confirm library-dialog info-dialog" aria-labelledby="info-edit-title" onClose={() => setEditing(null)}>
        {editing && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void save();
            }}
          >
            <h3 id="info-edit-title">{editing.kind === "skill" ? (editing.fresh ? "New skill" : editing.key) : LABEL[editing.kind]}</h3>
            {editing.kind === "instructions" && (
              <textarea className="field" rows={12} value={editing.text} aria-label={LABEL[editing.kind]} autoFocus onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
            )}
            {editing.kind === "skill" && (
              <>
                {editing.fresh && (
                  <label className="field-label">
                    Name
                    <input
                      className="field"
                      value={editing.key}
                      placeholder="weekly-report"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      onChange={(e) => setEditing({ ...editing, key: e.target.value.toLowerCase() })}
                    />
                  </label>
                )}
                <textarea
                  className="field code-field"
                  rows={14}
                  value={editing.text}
                  aria-label="SKILL.md"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                />
                {editing.files.length > 1 && <p className="field-note muted">Its other {editing.files.length - 1} files stay as they are.</p>}
              </>
            )}
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              {editing.kind === "skill" && !editing.fresh && (
                <button
                  type="button"
                  className="quiet danger-text"
                  disabled={busy}
                  onClick={async () => {
                    if (await apply({ op: "remove", kind: "skill", key: editing.key })) setEditing(null);
                  }}
                >
                  Remove
                </button>
              )}
              <button type="button" className="quiet" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button className="primary" disabled={busy || offline}>
                Save
              </button>
            </div>
          </form>
        )}
      </dialog>
    </section>
  );
}

function Section({ title, onEdit, disabled, children }: { title: string; onEdit: () => void; disabled: boolean; children: React.ReactNode }) {
  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>{title}</h3>
        <button className="quiet small-link" onClick={onEdit} disabled={disabled}>
          Edit
        </button>
      </div>
      <div className="info-card">{children}</div>
    </section>
  );
}

function Text({ value, empty }: { value: string; empty: string }) {
  return value.trim() ? <p className="info-text">{value}</p> : <p className="muted info-text">{empty}</p>;
}

function when(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
